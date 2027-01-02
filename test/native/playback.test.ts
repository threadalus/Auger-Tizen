// The native playback controller against the fake Silo's playback operations and a fake AVPlay
// that keeps the platform's state order and uncancellable callbacks. Each test checks the server
// requests and source positions, not only what the player shows.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { AudiobookSleepTimer } from "../../src/player/audiobookSleepTimer.ts";
import { type PlaybackDeps, type PlaybackError, PlaybackController, type PlaybackView, type PlayRequest } from "../../src/player/controller.ts";
import type { EpisodeSpoilerSettings } from "../../src/ui/episodeSpoilers.ts";
import { onDeckPlay } from "../../src/player/nextEpisode.ts";
import { decodeItemDetail } from "../../src/contracts/v2/catalog.ts";
import { playChoices } from "../../src/ui/browseModel.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { transportLock } from "../../src/player/avplayTransport.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { FakeSilo, fixture, problem, type RecordedRequest, type Reply } from "./support/fakeSilo.ts";
import { ManualClock } from "./support/clock.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { SettingsState } from "../../src/ui/settingsState.ts";
import { PreplayAudioPreference } from "../../src/ui/preplayAudioPreference.ts";
import { NEXT_UP_KEY } from "../../src/contracts/v2/settings.ts";
import { FakeCatalog } from "./support/fakeCatalog.ts";
import { BITRATE_KEY, HDR_KEY, SEEK_BACK_KEY, SEEK_FORWARD_KEY, SEEK_KEYS } from "../../src/contracts/v2/settings.ts";
import { DiagnosticsCollector } from "../../src/diagnostics.ts";
import { incidentAutoEligible, playbackIncident } from "../../src/diagnosticsIncident.ts";
import { clientCapabilities, playbackContext } from "../../src/player/capabilities.ts";
import { operations } from "../../src/api/operations.ts";
import { setAppLanguage } from "../../src/i18n/language.ts";
import { registerSourceCatalogs } from "./support/catalogs.ts";
import { connected, type Harness, signIn } from "./support/harness.ts";
import { PlayerSettingsFlusher, sessionPlayerSettingsTransport } from "../../src/player/playerSettingsFlusher.ts";
import { StartupSettingsCache } from "../../src/player/startupSettings.ts";
import { endCreditsStart } from "../../src/player/controller.ts";
import { UpNext, type UpNextPlayer } from "../../src/player/upNext.ts";
import { SKIP_PROMPT_MS, SkipPrompt } from "../../src/player/skipPrompt.ts";

const MOVIE: PlayRequest = { contentId: "movie-1", fileId: "42", title: "Movie", startSeconds: 12.5 };

test("READY foreground restore reapplies the selected speed and aspect", async () => {
    const r = await rig();
    const applied: string[] = [];
    Object.assign(r.avplay, {
        setSpeed: (value: number) => applied.push(`speed ${value}`),
        setDisplayMethod: (value: string) => applied.push(value),
    });
    await playMovie(r);
    r.controller.setVideo("speed", "2");
    r.controller.setVideo("aspect", "Stretch");
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls.at(-1)?.startsWith("seekTo")) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    applied.length = 0;
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.deepEqual(applied, ["speed 2", "PLAYER_DISPLAY_MODE_FULL_SCREEN"]);
    r.controller.destroy();
});

test("chapter pictures renew once after ten minutes and keep the last set through a failure", async () => {
    const r = await rig();
    const path = "/watch/movie-1?file_id=42";
    const pictures = (url: string) => ({ status: 200, body: { versions: [{ file_id: "42", chapters: [
        { index: 0, title: "First", start_seconds: 0, end_seconds: 90, thumbnail_url: url },
    ] }] } });
    r.h.fake.script(path, pictures("/first"), pictures("/first"));
    await playMovie(r);
    r.controller.setPaused(true);
    const thumbnail = () => {
        const current = last(r.views);
        assert.ok(current.phase === "paused");
        assert.equal(current.hud?.chapterState, "ready");
        return current.hud?.chapters[0]?.thumbnailUrl;
    };
    assert.equal(thumbnail(), "/first");
    const reads = () => r.h.fake.requests.filter(request => request.path === path).length;
    const before = reads();
    r.h.fake.scripted.set(path, [pictures("/fresh"), problem(404, "not_found", "Unavailable")]);
    await r.h.clock.advance(600_000);
    r.controller.renewChapterPictures();
    await r.h.clock.advance(1);
    assert.equal(reads(), before);
    r.controller.renewChapterPictures();
    r.controller.renewChapterPictures();
    assert.equal(thumbnail(), "/first");
    await r.h.clock.advance(0);
    assert.equal(reads(), before + 1);
    assert.equal(thumbnail(), "/fresh");
    await r.h.clock.advance(600_001);
    r.controller.renewChapterPictures();
    await r.h.clock.advance(0);
    assert.equal(reads(), before + 2);
    assert.equal(thumbnail(), "/fresh");
    assert.equal(sessionIds(r.server).length, 1);
    r.controller.destroy();
});

test("HUD chapters read the effective watch file, expose failures and retry without restarting playback", async () => {
    const r = await rig();
    r.h.fake.script("/watch/movie-1?file_id=42", problem(404, "not_found", "Unavailable"));
    await playMovie(r);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.hud?.chapterState, "failed", JSON.stringify(r.h.fake.requests.filter(request => request.path.includes("watch"))));
    r.h.fake.script("/watch/movie-1?file_id=42", { status: 200, body: { versions: [{ file_id: "42", chapters: [{ index: 0, title: "First", start_seconds: 0, end_seconds: 90 }] }] } });
    r.controller.retryChapters();
    await r.h.clock.advance(0);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.deepEqual(view.hud?.chapters, [{ index: 0, title: "First", seconds: 0 }]);
    assert.equal(sessionIds(r.server).length, 1);
    r.controller.destroy();
});

// Apple writes Auto-play next for this TV only, from the player's Video pane and from Up Next alike: setAutoPlayNextEpisode →
// enqueueDeviceValue (silo-apple 449ba47 PlayerSettings.swift:1107-1110; tvOS/TVPlayerInfoHUD.swift:880-881) (#759).
test("the Auto-play toggle saves this TV's value, so the change always takes effect here (#759)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r);
    r.controller.toggleAutoNext();
    await r.h.clock.advance(750);
    const writes = r.h.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next"));
    assert.deepEqual(writes.map(request => request.path), ["/settings/values/playback.auto_play_next?scope=profile_device"]);
    assert.deepEqual(writes[0]?.body, { value: false });
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.hud?.autoNext, false, "this TV's value wins over the profile's");
    assert.equal(view.hud?.message, "", "no override message");
    r.controller.destroy();
});

// PlayerViewModel.setNextUpAutoPlayEnabled (silo-apple 449ba47 PlayerViewModel.swift:4230-4239): Off cancels the countdown, On starts it again.
test("turning Auto-play off on the finished card stops its countdown, and on starts it again (#759)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10);
    assert.equal(completion(r).autoNext, true);
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    assert.equal(completion(r).autoNext, false);
    assert.equal(completion(r).countdown, undefined, "Off cancels the countdown");
    await r.h.clock.advance(15000);
    assert.equal(bodies(r.h, "/start").length, 1, "and nothing plays on its own");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    assert.equal(completion(r).autoNext, true);
    assert.equal(completion(r).countdown, 10, "On starts Apple's 10 seconds again");
    await r.h.clock.advance(11000);
    assert.equal(bodies(r.h, "/start").length, 2, "and the next episode plays");
    r.controller.destroy();
});

test("live autoplay debounces, retries transient failures, holds exhausted writes, and shows no player error (#810)", async () => {
    const r = await autoplayRig(false);
    await playMovie(r);
    r.h.fake.script("/settings/values/playback.auto_play_next?scope=profile_device", ...Array.from({ length: 6 }, () => ({ status: 503, body: { error: "unavailable" } })));
    // Rapid presses coalesce during the 750 ms debounce into one write of the latest value (true).
    r.controller.toggleAutoNext();
    r.controller.toggleAutoNext();
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.hud?.autoNext, true);
    assert.equal(view.hud?.busy, false, "flusher writes never lock the player HUD");
    assert.equal(view.hud?.message ?? "", "", "player HUD shows no saving or failure text");
    assert.equal(r.h.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next")).length, 0);
    // Initial debounced attempt (750 ms) + 5 automatic retries (1 s, 2 s, 4 s, 8 s, 16 s) = 6 PUTs.
    await r.h.clock.advance(750);
    assert.equal(r.h.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next")).length, 1);
    for (const delay of [1000, 2000, 4000, 8000, 16000]) {
        await r.h.clock.advance(delay);
    }
    assert.equal(r.h.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next")).length, 6);
    await r.h.clock.advance(60_000);
    assert.equal(r.h.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next")).length, 6, "no more automatic retries once held");
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.hud?.autoNext, true, "local choice stays in effect while held");
    assert.equal(view.hud?.message ?? "", "", "player still shows no error when held");
    r.controller.destroy();
});

test("EOF waits for a pending Auto-play save before starting a countdown", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r, EPISODE);
    const hold = r.h.fake.hold("/settings/values/playback.auto_play_next?scope=profile_device");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    r.settings.profile().set("playback.auto_play_next", true);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1, "the old effective value must not start the next episode while the save is pending");
    assert.equal(completion(r).countdown, undefined);
    r.settings.profile().set("playback.auto_play_next", false);
    hold.release();
    await r.h.clock.advance(15000);
    assert.equal(completion(r).countdown, undefined);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

test("a discovery settings read started before a save cannot overwrite Auto-play next", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    // Discovery reads the preference at the first frame (as Apple's lookup starts once the item loads): hold it after the start's own reads.
    const path = "/settings/values/effective?keys=playback.auto_play_next";
    const hold = await playMovieWith(r, EPISODE, () => r.h.fake.hold(path));
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 20) * 1000);
    await r.h.clock.advance(0);
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    const saved = last(r.views);
    assert.ok(saved.phase === "playing");
    assert.equal(saved.hud?.autoNext, false);
    hold.release();
    await r.h.clock.advance(0);
    const later = last(r.views);
    assert.ok(later.phase === "playing");
    assert.equal(later.hud?.autoNext, false);
    r.controller.destroy();
});

test("a failed discovery settings read cannot turn Auto-play off while an Off-to-On save is pending (#816)", async () => {
    const r = await autoplayRig(false);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", false);
    const episodePart = "/catalog/series/series%3As1/seasons?image_size=small";
    const autoNextRead = "/settings/values/effective?keys=playback.auto_play_next";
    const unavailable = problem(500, "internal_error", "Unavailable");
    await playMovieWith(r, EPISODE, () => {
        // Fail only the first-frame episode lookup so entering the Up Next window triggers a discovery retry during the held save.
        r.h.fake.script(episodePart, unavailable);
    });
    await r.h.clock.advance(0);
    const initial = last(r.views);
    assert.ok(initial.phase === "playing" && initial.durationSeconds !== undefined);
    assert.equal(initial.hud?.autoNext, false, "Auto-play starts Off");
    const hold = r.h.fake.hold("/settings/values/playback.auto_play_next?scope=profile_device");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(750);
    const pending = last(r.views);
    assert.ok(pending.phase === "playing");
    assert.equal(pending.hud?.autoNext, true, "Auto-play switches On while the save is held");
    // Fail the discovery read started at the current settingsEpoch while the save is still pending.
    const readsBefore = r.h.fake.requests.filter(request => request.path === autoNextRead).length;
    r.h.fake.script(autoNextRead, unavailable);
    r.avplay.tick((initial.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === autoNextRead).length, readsBefore + 1, "the discovery retry issued the failed Auto-play read");
    const afterFailedRead = last(r.views);
    assert.ok(afterFailedRead.phase === "playing");
    assert.equal(afterFailedRead.hud?.autoNext, true, "the failed discovery read does not flip Auto-play back Off while the save is pending");
    // Leave the early prompt window so EOF exercises the 10 s completion countdown rather than immediate prompt handoff.
    r.avplay.tick(1000);
    await r.h.clock.advance(0);
    hold.release();
    await r.h.clock.advance(0);
    const confirmed = last(r.views);
    assert.ok(confirmed.phase === "playing");
    assert.equal(confirmed.hud?.autoNext, true, "Auto-play stays On after the save confirms");
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).autoNext, true);
    assert.equal(completion(r).countdown, 10, "countdown behaviour stays intact");
    await r.h.clock.advance(11000);
    assert.equal(bodies(r.h, "/start").length, 2, "next episode autoplays");
    r.controller.destroy();
});

test("a completed Shuffle item refreshes GET /shuffles/{id} before offering its next pick, skips via /skip, and advances via /advance (#778)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", scope: { kind: "library", id: "12", title: "Movies" }, current: { content_id: MOVIE.contentId }, next: { content_id: "movie-2" } } });
    r.h.fake.script("/shuffles/sh1/skip", { status: 200, body: { id: "sh1", scope: { kind: "library", id: "12", title: "Movies" }, current: { content_id: MOVIE.contentId }, next: { content_id: "movie-3" } } });
    r.h.fake.script("/shuffles/sh1/advance", { status: 200, body: { id: "sh1", scope: { kind: "library", id: "12", title: "Movies" }, current: { content_id: "movie-3" }, next: { content_id: "movie-4" } } });
    scriptParts(r, [{ file_id: "42", duration_seconds: 3000 }]);
    r.h.fake.script("/watch/movie-2", { status: 200, body: { content_id: "movie-2", type: "movie", title: "Second", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } });
    r.h.fake.script("/watch/movie-3", { status: 200, body: { content_id: "movie-3", type: "movie", title: "Third", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } });
    r.h.fake.script("/watch/movie-3", { status: 200, body: { content_id: "movie-3", type: "movie", title: "Third", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } });
    r.server.items.set("movie-3", ["43"]);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1" });
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    assert.equal(completion(r).next?.contentId, "movie-2");
    assert.equal(completion(r).shuffleScopeLabel, "Movies");
    assert.equal(completion(r).countdown, 10);
    r.controller.pickAnother();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    const skips = r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/skip");
    assert.equal(skips.length, 1);
    assert.deepEqual(skips[0]?.body, { next_content_id: "movie-2" });
    assert.equal(completion(r).next?.contentId, "movie-3");
    assert.equal(completion(r).countdown, 10);
    // Playing the next pick calls POST /shuffles/sh1/advance with from_content_id.
    r.controller.playNext();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    const advance = r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance");
    assert.equal(advance.length, 1);
    assert.deepEqual(advance[0]?.body, { from_content_id: MOVIE.contentId });
    assert.equal(bodies(r.h, "/start").length, 2);
    r.controller.destroy();
});

/** A Shuffle's finished card, with movie-2 announced. */
async function finishedShuffle(beforeEnd: (r: Rig) => Promise<void> = async () => undefined): Promise<Rig> {
    const r = await autoplayRig(true);
    r.h.fake.script("/shuffles/sh1", shuffleAnswer(MOVIE.contentId, "movie-2"));
    r.h.fake.script("/watch/movie-2", pickAnswer("movie-2", "Second", "43"), pickAnswer("movie-2", "Second", "43"));
    r.server.items.set("movie-2", ["43"]);
    scriptParts(r, [{ file_id: "42", duration_seconds: 3000 }]);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1" });
    await beforeEnd(r);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).next?.contentId, "movie-2");
    return r;
}

test("a Shuffle that cannot move on says so, counts nothing down, and Play Now asks again", async () => {
    const r = await finishedShuffle();
    r.h.fake.script("/shuffles/sh1/advance", problem(500, "internal_error", "Unavailable"), shuffleAnswer("movie-2", "movie-4"));
    r.controller.playNext();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).shuffleActionError, "upNext.shuffleContinueFailed");
    assert.equal(completion(r).next?.contentId, "movie-2", "the announced pick stays");
    await r.h.clock.advance(30_000);
    assert.equal(completion(r).countdown, undefined);
    assert.equal(bodies(r.h, "/start").length, 1, "nothing starts on its own after the failure");
    r.controller.playNext();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 2);
    r.controller.destroy();
});

test("the Sleep Timer running out while a Shuffle moves on keeps the next pick from starting", async () => {
    // The movie ends a second before the timer runs out.
    const r = await finishedShuffle(async rig => {
        rig.controller.setSleepTimer(5);
        await rig.h.clock.advance(299_000);
    });
    r.h.fake.script("/shuffles/sh1/advance", shuffleAnswer("movie-2", "movie-4"), shuffleAnswer("movie-2", "movie-4"));
    const moving = r.h.fake.hold("/shuffles/sh1/advance", true);
    r.controller.playNext();
    await r.h.clock.advance(2_000);
    moving.release();
    await r.h.clock.advance(30_000);
    assert.equal(bodies(r.h, "/start").length, 1, "nothing starts while the viewer sleeps");
    r.controller.playNext();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "Play Now still works");
    r.controller.destroy();
});

test("Pick Another failure shows upNext.pickAnotherFailed and restarts the countdown (#778)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", scope: { kind: "season", id: "s2", title: "Season 2", parent_title: "Breaking Bad" }, current: { content_id: MOVIE.contentId }, next: { content_id: "movie-2" } } });
    r.h.fake.script("/shuffles/sh1/skip", problem(500, "internal_error", "Unavailable"));
    scriptParts(r, [{ file_id: "42", duration_seconds: 3000 }]);
    r.h.fake.script("/watch/movie-2", { status: 200, body: { content_id: "movie-2", type: "movie", title: "Second", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } });
    await playMovie(r, { ...MOVIE, shuffleId: "sh1" });
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).shuffleScopeLabel, "Breaking Bad · Season 2");
    r.controller.pickAnother();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).next?.contentId, "movie-2", "failed skip keeps the announced pick");
    assert.equal(completion(r).shuffleActionError, "upNext.pickAnotherFailed");
    assert.equal(completion(r).countdown, 10, "countdown restarts after failed Pick Another");
    r.controller.destroy();

    // If /skip succeeds on the server but /watch/{replacement} fails, do not advertise the skipped pick or auto-play it; offer Retry to refresh.
    const partial = await autoplayRig(true);
    partial.settings.overrides.delete("playback.auto_play_next");
    partial.settings.profile().set("playback.auto_play_next", true);
    partial.h.fake.script("/shuffles/sh1",
        { status: 200, body: { id: "sh1", scope: { kind: "library", id: "12", title: "Movies" }, current: { content_id: MOVIE.contentId }, next: { content_id: "movie-2" } } },
        { status: 200, body: { id: "sh1", scope: { kind: "library", id: "12", title: "Movies" }, current: { content_id: MOVIE.contentId }, next: { content_id: "movie-3" } } },
    );
    partial.h.fake.script("/shuffles/sh1/skip", { status: 200, body: { id: "sh1", scope: { kind: "library", id: "12", title: "Movies" }, current: { content_id: MOVIE.contentId }, next: { content_id: "movie-3" } } });
    scriptParts(partial, [{ file_id: "42", duration_seconds: 3000 }]);
    partial.h.fake.script("/watch/movie-2", { status: 200, body: { content_id: "movie-2", type: "movie", title: "Second", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } });
    partial.h.fake.script("/watch/movie-3",
        problem(500, "internal_error", "Unavailable"),
        { status: 200, body: { content_id: "movie-3", type: "movie", title: "Third", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } },
    );
    await playMovie(partial, { ...MOVIE, shuffleId: "sh1" });
    partial.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await partial.h.clock.advance(0);
    partial.controller.pickAnother();
    for (let step = 0; step < 6; step++) await partial.h.clock.advance(0);
    assert.equal(completion(partial).state, "failed", "partial skip failure clears the stale skipped pick");
    assert.equal(completion(partial).next, undefined);
    assert.equal(completion(partial).retryable, true);
    assert.equal(completion(partial).countdown, undefined, "no countdown while the replacement pick is unresolved");
    await partial.h.clock.advance(15_000);
    assert.equal(bodies(partial.h, "/start").length, 1, "does not auto-play after a partial skip failure");
    partial.controller.retryCompletion();
    for (let step = 0; step < 6; step++) await partial.h.clock.advance(0);
    assert.equal(completion(partial).state, "ready");
    assert.equal(completion(partial).next?.contentId, "movie-3", "Retry refreshes GET /shuffles/{id} and offers the server's replacement pick");
    partial.controller.destroy();

    // If /advance succeeds on the server but /watch/{current} fails, clear the card to a retryable failure (blocking Pick Another) and retry resolving the promoted pick directly.
    const partialAdvance = await autoplayRig(true);
    partialAdvance.settings.overrides.delete("playback.auto_play_next");
    partialAdvance.settings.profile().set("playback.auto_play_next", true);
    partialAdvance.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", scope: { kind: "library", id: "12", title: "Movies" }, current: { content_id: MOVIE.contentId }, next: { content_id: "movie-2" } } });
    partialAdvance.h.fake.script("/shuffles/sh1/advance", { status: 200, body: { id: "sh1", scope: { kind: "library", id: "12", title: "Movies" }, current: { content_id: "movie-2" }, next: { content_id: "movie-3" } } });
    scriptParts(partialAdvance, [{ file_id: "42", duration_seconds: 3000 }]);
    partialAdvance.h.fake.script("/watch/movie-2",
        { status: 200, body: { content_id: "movie-2", type: "movie", title: "Second", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } },
        problem(500, "internal_error", "Unavailable"),
        { status: 200, body: { content_id: "movie-2", type: "movie", title: "Second", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } },
    );
    partialAdvance.server.items.set("movie-2", ["43"]);
    await playMovie(partialAdvance, { ...MOVIE, shuffleId: "sh1" });
    partialAdvance.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await partialAdvance.h.clock.advance(0);
    partialAdvance.controller.playNext();
    for (let step = 0; step < 6; step++) await partialAdvance.h.clock.advance(0);
    assert.equal(completion(partialAdvance).state, "failed", "partial advance failure hides Pick Another and enters retryable failure");
    assert.equal(completion(partialAdvance).next, undefined);
    assert.equal(completion(partialAdvance).retryable, true);
    partialAdvance.controller.pickAnother();
    await partialAdvance.h.clock.advance(0);
    assert.equal(partialAdvance.h.fake.requests.filter(request => request.path === "/shuffles/sh1/skip").length, 0, "Pick Another cannot run after /advance promoted the pick");
    partialAdvance.controller.retryCompletion();
    for (let step = 0; step < 8; step++) await partialAdvance.h.clock.advance(0);
    assert.equal(partialAdvance.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1, "Retry resolves the promoted pick without calling /advance again");
    assert.equal(bodies(partialAdvance.h, "/start").length, 2, "Retry starts the promoted pick");
    partialAdvance.controller.destroy();
});

test("the next Shuffle pick starts and reports progress from zero although it has a saved position", async () => {
    const r = await episodeRig();
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", current: { content_id: EPISODE.contentId }, next: { content_id: "episode:s1e13" } } });
    r.h.fake.script("/shuffles/sh1/advance", { status: 200, body: { id: "sh1", current: { content_id: "episode:s1e13" }, next: { content_id: "episode:s1e13" } } });
    const nextDetail = { status: 200, body: { content_id: "episode:s1e13", type: "episode", title: "Next", season_number: 1, episode_number: 13, versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false, position_seconds: 900, last_file_id: "43" } } };
    r.h.fake.script("/watch/episode%3As1e13", nextDetail, nextDetail);
    await playMovie(r, { ...EPISODE, shuffleId: "sh1" });
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    const ready = completion(r);
    assert.equal(ready.state, "ready");
    assert.equal(ready.next?.startSeconds, 0);
    r.controller.playNext();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    const starts = bodies(r.h, "/start");
    assert.equal(starts[1]?.file_id, "43");
    assert.equal(starts[1]?.start_position, 0);
    assert.equal(r.avplay.calls.some(call => call.startsWith("seekTo")), false);
    r.controller.destroy();
});

const PART_VERSIONS = [
    { file_id: "42", duration_seconds: 3000, resolution: "1080p", presentation_group_key: "g", presentation_part_index: 1 },
    { file_id: "43", duration_seconds: 3000, resolution: "1080p", presentation_group_key: "g", presentation_part_index: 2 },
];

function scriptParts(r: Rig, versions: readonly Record<string, unknown>[] = PART_VERSIONS): void {
    r.h.fake.script("/watch/movie-1", { status: 200, body: { content_id: "movie-1", type: "movie", title: "Movie", versions, user_data: { played: false } } });
}

// Apple plays every part of a Shuffle pick before it advances (silo-apple 27cf4a2 PlayerViewModel.nextShufflePart / playShufflePart).
test("a Shuffle pick's next part plays from its beginning after the finished part is reported, and the Shuffle does not advance", async () => {
    const r = await rig();
    scriptParts(r);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.deepEqual(ops(r.h), ["GET /playback/capabilities", "POST /playback/start", "DELETE /playback/S1", "GET /playback/capabilities", "POST /playback/start"], "part 1 is stopped at its end before part 2 starts");
    const starts = bodies(r.h, "/start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1]?.file_id, "43");
    assert.equal(starts[1]?.start_position, 0);
    assert.equal(r.h.fake.requests.some(request => request.path === "/shuffles/sh1/advance"), false);
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("the last part of a Shuffle pick refreshes the Shuffle once, after the earlier part", async () => {
    const r = await rig();
    scriptParts(r);
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", current: { content_id: MOVIE.contentId }, next: { content_id: MOVIE.contentId } } });
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    scriptParts(r);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    const reads = r.h.fake.requests.filter(request => request.method === "GET" && request.path === "/shuffles/sh1");
    assert.equal(reads.length, 1);
    assert.equal(bodies(r.h, "/start").length, 2, "no third part");
    assert.equal(last(r.views).phase, "completion");
    r.controller.destroy();
});

test("an early Shuffle stop gets the full warning after checking for a later part (#1360)", async () => {
    const r = await rig();
    scriptParts(r, [PART_VERSIONS[0] as Record<string, unknown>]);
    r.h.fake.script("/shuffles/sh1", shuffleAnswer(MOVIE.contentId, MOVIE.contentId));
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    const parts = r.h.fake.hold("/watch/movie-1");
    r.avplay.tick(600000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(3000);
    assert.equal(last(r.views).phase, "loading");
    parts.release();
    await r.h.clock.advance(5999);
    assert.equal(completion(r).showConnectionLost, true);
    await r.h.clock.advance(1);
    assert.equal(completion(r).showConnectionLost, false);
    r.controller.destroy();
});

test("a Shuffle pick with no later part refreshes the Shuffle", async () => {
    const r = await rig();
    scriptParts(r, [PART_VERSIONS[0] as Record<string, unknown>]);
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", current: { content_id: MOVIE.contentId }, next: { content_id: MOVIE.contentId } } });
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.method === "GET" && request.path === "/shuffles/sh1").length, 1);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

// silo-apple b4da090b: PlayerViewModel.updateNextUpPresentation and beginNextUpPostroll offer a Shuffle's announced pick before
// its end; playNextShufflePick advances it and pickAnotherShufflePick replaces it while the video plays.
const SHUFFLE_SCOPE = { kind: "library", id: "12", title: "Movies" };
const shuffleAnswer = (current: string, next: string): Reply => ({ status: 200, body: { id: "sh1", scope: SHUFFLE_SCOPE, current: { content_id: current }, next: { content_id: next } } });
const pickAnswer = (contentId: string, title: string, fileId: string): Reply => ({ status: 200, body: { content_id: contentId, type: "movie", title, versions: [{ file_id: fileId, duration_seconds: 3000 }], user_data: { played: false } } });

async function shufflePreEnd(autoNext: boolean, options: { readonly promptSeconds?: number; readonly parts?: readonly Record<string, unknown>[] } = {}): Promise<Rig & { readonly durationSeconds: number }> {
    const r = await autoplayRig(autoNext, options.promptSeconds);
    for (let read = 0; read < 3; read++) {
        scriptParts(r, options.parts ?? [{ file_id: "42", duration_seconds: 7200 }]);
        r.h.fake.script("/shuffles/sh1", shuffleAnswer(MOVIE.contentId, "movie-2"));
    }
    r.h.fake.script("/shuffles/sh1/advance", shuffleAnswer("movie-2", "movie-4"));
    for (let read = 0; read < 4; read++) r.h.fake.script("/watch/movie-2", pickAnswer("movie-2", "Second", "43"));
    r.server.items.set("movie-2", ["43"]);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 20) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    return { ...r, durationSeconds: view.durationSeconds };
}

function upNext(r: Rig): NonNullable<Extract<PlaybackView, { phase: "playing" | "paused" }>["upNext"]> {
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.upNext !== undefined, `the pre-end card is up (phase ${view.phase})`);
    return view.upNext;
}

const shuffleReads = (r: Rig): number => r.h.fake.requests.filter(request => request.method === "GET" && request.path === "/shuffles/sh1").length;

test("a Shuffle pick entering the prompt window offers the announced pick before its end, read when the window opens (#1026)", async () => {
    const r = await shufflePreEnd(true);
    const card = upNext(r);
    assert.equal(card.next?.contentId, "movie-2");
    assert.equal(card.shuffle, true);
    assert.equal(card.status, "Up Next at Random");
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.nextButton === "shuffle");
    assert.equal(card.countdown, 20, "Auto-play counts down to the end, as for a next episode");
    assert.equal(shuffleReads(r), 1);
    assert.equal(ops(r.h).includes("DELETE /playback/S1"), false, "the pick keeps playing");
    r.controller.destroy();
});

test("the Shuffle button reopens the announced pick without another request", async () => {
    const r = await shufflePreEnd(true);
    r.controller.keepWatching();
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.upNext === undefined && view.nextButton === "shuffle");
    r.controller.showUpNext();
    assert.equal(upNext(r).next?.contentId, "movie-2");
    assert.equal(shuffleReads(r), 1);
    r.controller.destroy();
});

test("Play Next Up on the pre-end Shuffle card ends the pick, advances the Shuffle once and starts the new pick from its beginning (#1026)", async () => {
    const r = await shufflePreEnd(true);
    r.controller.playNext();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    const advances = r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance");
    assert.equal(advances.length, 1);
    assert.deepEqual(advances[0]?.body, { from_content_id: MOVIE.contentId });
    const stopAt = r.h.fake.requests.findIndex(request => request.method === "DELETE" && request.path.startsWith("/playback/"));
    assert.ok(stopAt !== -1 && stopAt < r.h.fake.requests.findIndex(request => request.path === "/shuffles/sh1/advance"), "the pick's session ends before the Shuffle advances");
    const starts = bodies(r.h, "/start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1]?.file_id, "43");
    assert.equal(starts[1]?.start_position, 0);
    r.controller.destroy();
});

// S95C at 3cc99e8a: AVPlay's last position lands past the plan's duration (1445 s played of a 1444 s plan).
test("a last position past the plan's duration advances the Shuffle once, with no second countdown (#1026)", async () => {
    const r = await shufflePreEnd(true);
    r.avplay.tick((r.durationSeconds + 0.6) * 1000);
    await r.h.clock.advance(0);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1);
    assert.equal(r.views.some(view => view.phase === "completion" && view.countdown !== undefined), false, "no finished-card countdown");
    r.controller.destroy();
});

test("a last position past the plan's duration keeps Keep Watching's dismissal, so the end counts nothing down (#1026)", async () => {
    const r = await shufflePreEnd(true);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    r.avplay.tick((r.durationSeconds + 0.6) * 1000);
    await r.h.clock.advance(0);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, undefined);
    assert.equal(r.h.fake.requests.some(request => request.path === "/shuffles/sh1/advance"), false);
    r.controller.destroy();
});

// silo-apple b4da090b: PlayerViewModel.updateNextUpCountdownForActivePlayback plays the next item once 0.35 s or less of the plan is left.
async function episodeNearEnd(autoNext: boolean): Promise<Rig & { readonly durationSeconds: number }> {
    const r = await autoplayRig(autoNext);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 20) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(upNext(r).next?.contentId, "episode:s1e13");
    return { ...r, durationSeconds: view.durationSeconds };
}

test("a next episode's pre-end countdown reaching the plan's end starts it without waiting for the stream to end (#1051)", async () => {
    const r = await episodeNearEnd(true);
    r.avplay.tick((r.durationSeconds - 0.5) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1, "half a second left still counts down");
    r.avplay.tick((r.durationSeconds - 0.3) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "the next episode starts");
    assert.equal(bodies(r.h, "/start")[1]?.file_id, "43");
    r.controller.destroy();
});

test("a pre-end card over media longer than the plan starts the next episode at the plan's end, not at the stream's (#1051)", async () => {
    const r = await episodeNearEnd(true);
    r.avplay.tick((r.durationSeconds + 30) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    r.controller.destroy();
});

test("a handoff after the position jumps past the plan's end reports the plan's duration, not the position (#1051)", async () => {
    const r = await autoplayRig(true);
    const id = await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 20) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.avplay.tick((view.durationSeconds + 30) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    assert.deepEqual(bodies(r.h, `/playback/${id}`).map(body => body.position), [view.durationSeconds], "the final STOP reports the duration");
    assert.ok(bodies(r.h, "/progress").every(body => body.position === view.durationSeconds), "progress inside the window reports the duration");
    r.controller.destroy();
});

test("with Auto-play off or after Keep Watching the plan's end starts nothing before the stream ends (#1051)", async () => {
    for (const keepWatching of [false, true]) {
        const r = await episodeNearEnd(keepWatching);
        if (keepWatching) {
            r.controller.keepWatching();
            await r.h.clock.advance(0);
        }
        r.avplay.tick((r.durationSeconds - 0.1) * 1000);
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(bodies(r.h, "/start").length, 1, keepWatching ? "Keep Watching holds the advance" : "Auto-play off holds the advance");
        r.controller.destroy();
    }
});

test("a Show Up Next card opened with Up Next timing at the end starts the next episode at the plan's end (#1051)", async () => {
    const r = await autoplayRig(true, 0);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 50) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.controller.showUpNext();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(upNext(r).countdown, 50);
    r.avplay.tick((view.durationSeconds - 0.3) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "the next episode starts");
    r.controller.destroy();
});

test("a Show Up Next card on a plan with a zero duration starts nothing on its own (#1051)", async () => {
    const r = await autoplayRig(true);
    r.server.next.push({ durationSeconds: 0 });
    await playMovie(r, EPISODE);
    r.avplay.tick(100000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.controller.showUpNext();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.avplay.tick(101000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

test("a Shuffle pick's pre-end countdown reaching the plan's end advances the Shuffle once (#1051)", async () => {
    const r = await shufflePreEnd(true);
    r.avplay.tick((r.durationSeconds - 0.3) * 1000);
    for (let step = 0; step < 12; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1);
    assert.equal(bodies(r.h, "/start").length, 2);
    r.controller.destroy();
});

test("a last position past the plan's duration keeps a next episode's pre-end card, so the end starts it with no second countdown (#1026)", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 20) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(upNext(r).next?.contentId, "episode:s1e13");
    r.avplay.tick((view.durationSeconds + 0.6) * 1000);
    await r.h.clock.advance(0);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "the next episode starts at the end");
    assert.equal(r.views.some(candidate => candidate.phase === "completion" && candidate.countdown !== undefined), false, "no finished-card countdown");
    r.controller.destroy();
});

test("a pre-end Shuffle countdown that runs out advances the Shuffle once at the end, with no second countdown (#1026)", async () => {
    const r = await shufflePreEnd(true);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1);
    assert.equal(r.views.some(view => view.phase === "completion" && view.countdown !== undefined), false, "no finished-card countdown");
    const starts = bodies(r.h, "/start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1]?.file_id, "43");
    assert.equal(starts[1]?.start_position, 0);
    r.controller.destroy();
});

test("Pick Another on the pre-end Shuffle card replaces the pick while the video plays (#1026)", async () => {
    const r = await shufflePreEnd(true);
    r.h.fake.script("/shuffles/sh1/skip", shuffleAnswer(MOVIE.contentId, "movie-3"));
    r.h.fake.script("/watch/movie-3", pickAnswer("movie-3", "Third", "44"));
    r.controller.pickAnother();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    const skips = r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/skip");
    assert.equal(skips.length, 1);
    assert.deepEqual(skips[0]?.body, { next_content_id: "movie-2" });
    assert.equal(upNext(r).next?.contentId, "movie-3");
    assert.equal(upNext(r).shuffleActionError, undefined);
    assert.equal(bodies(r.h, "/start").length, 1, "nothing new starts");
    assert.equal(ops(r.h).includes("DELETE /playback/S1"), false, "the pick keeps playing");
    r.controller.destroy();
});

// PlayerViewModel.startNextUpCountdownIfNeeded counts nothing down while a pick is replaced; the answer starts the countdown.
test("a pick that ends while its pre-end Pick Another is out waits for the replacement, then counts down on it (#1026)", async () => {
    const r = await shufflePreEnd(true);
    const skip = r.h.fake.hold("/shuffles/sh1/skip");
    r.h.fake.script("/shuffles/sh1/skip", shuffleAnswer(MOVIE.contentId, "movie-3"));
    r.h.fake.scripted.delete("/shuffles/sh1");
    r.h.fake.script("/shuffles/sh1", shuffleAnswer(MOVIE.contentId, "movie-3"));
    for (let read = 0; read < 2; read++) r.h.fake.script("/watch/movie-3", pickAnswer("movie-3", "Third", "44"));
    r.controller.pickAnother();
    await r.h.clock.advance(0);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.some(request => request.path === "/shuffles/sh1/advance"), false, "no advance while the pick is replaced");
    assert.equal(r.views.some(view => view.phase === "completion" && view.countdown !== undefined), false, "no countdown while the pick is replaced");
    skip.release();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).next?.contentId, "movie-3", "the finished card offers the replacement");
    assert.equal(completion(r).countdown, 10);
    r.controller.destroy();
});

// silo-apple b4da090b: PlayerViewModel.playNextShufflePick cancels a pending Pick Another (cancelShuffleOperations) and advances.
test("Play Next Up on the pre-end Shuffle card cancels a pending Pick Another and advances once (#1046)", async () => {
    const r = await shufflePreEnd(true);
    const skip = r.h.fake.hold("/shuffles/sh1/skip");
    r.h.fake.script("/shuffles/sh1/skip", shuffleAnswer(MOVIE.contentId, "movie-9"));
    r.h.fake.script("/watch/movie-9", pickAnswer("movie-9", "Ninth", "49"));
    r.controller.pickAnother();
    await r.h.clock.advance(0);
    r.controller.playNext();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    skip.release();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1);
    assert.equal(r.h.fake.requests.some(request => request.path === "/watch/movie-9"), false, "the cancelled Pick Another looks nothing up");
    assert.equal(r.views.some(view => (view.phase === "completion" && view.next?.contentId === "movie-9") || ((view.phase === "playing" || view.phase === "paused") && view.upNext?.next?.contentId === "movie-9")), false, "the card never offers the cancelled replacement");
    const starts = bodies(r.h, "/start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1]?.file_id, "43", "the advanced pick starts");
    r.controller.destroy();
});

/** Some view offered the cancelled replacement, or reported the cancelled Pick Another as failed. */
function offeredCancelledPick(r: Rig): boolean {
    return r.views.some(view => (view.phase === "completion" && (view.next?.contentId === "movie-9" || view.state === "failed" || view.shuffleActionError !== undefined))
        || ((view.phase === "playing" || view.phase === "paused") && (view.upNext?.next?.contentId === "movie-9" || view.upNext?.shuffleActionError !== undefined)));
}

test("a late answer to a cancelled pre-end Pick Another changes nothing while the Shuffle advances (#1046)", async () => {
    const r = await shufflePreEnd(true);
    const skip = r.h.fake.hold("/shuffles/sh1/skip", true);
    r.h.fake.script("/shuffles/sh1/skip", shuffleAnswer(MOVIE.contentId, "movie-9"));
    r.h.fake.script("/watch/movie-9", pickAnswer("movie-9", "Ninth", "49"));
    r.controller.pickAnother();
    await r.h.clock.advance(0);
    const advance = r.h.fake.hold("/shuffles/sh1/advance");
    r.controller.playNext();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1, "the advance is out");
    skip.release();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    assert.equal(offeredCancelledPick(r), false, "the late answer is dropped");
    advance.release();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, "43", "the advanced pick starts");
    r.controller.destroy();
});

test("a late answer to a cancelled finished-card Pick Another changes nothing while the Shuffle advances (#1046)", async () => {
    const r = await shufflePreEnd(false);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).next?.contentId, "movie-2");
    const skip = r.h.fake.hold("/shuffles/sh1/skip", true);
    r.h.fake.script("/shuffles/sh1/skip", shuffleAnswer(MOVIE.contentId, "movie-9"));
    r.h.fake.script("/watch/movie-9", pickAnswer("movie-9", "Ninth", "49"));
    r.controller.pickAnother();
    await r.h.clock.advance(0);
    const advance = r.h.fake.hold("/shuffles/sh1/advance");
    r.controller.playNext();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1, "the advance is out");
    skip.release();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    assert.equal(offeredCancelledPick(r), false, "the late answer is dropped");
    advance.release();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, "43", "the advanced pick starts");
    r.controller.destroy();
});

test("Play Next Up on the finished Shuffle card cancels a pending Pick Another and advances once (#1046)", async () => {
    const r = await shufflePreEnd(false);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).next?.contentId, "movie-2");
    const skip = r.h.fake.hold("/shuffles/sh1/skip");
    r.h.fake.script("/shuffles/sh1/skip", shuffleAnswer(MOVIE.contentId, "movie-9"));
    r.h.fake.script("/watch/movie-9", pickAnswer("movie-9", "Ninth", "49"));
    r.controller.pickAnother();
    await r.h.clock.advance(0);
    r.controller.playNext();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    skip.release();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1);
    assert.equal(r.h.fake.requests.some(request => request.path === "/watch/movie-9"), false, "the cancelled Pick Another looks nothing up");
    assert.equal(r.views.some(view => view.phase === "completion" && view.next?.contentId === "movie-9"), false, "the card never offers the cancelled replacement");
    const starts = bodies(r.h, "/start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1]?.file_id, "43", "the advanced pick starts");
    r.controller.destroy();
});

test("Retry after a pre-end Play Next Up whose new pick failed to load advances the Shuffle only once (#1026)", async () => {
    const r = await shufflePreEnd(true);
    r.h.fake.scripted.delete("/watch/movie-2");
    r.h.fake.script("/watch/movie-2", problem(500, "internal_error", "Unavailable"));
    for (let read = 0; read < 3; read++) r.h.fake.script("/watch/movie-2", pickAnswer("movie-2", "Second", "43"));
    r.controller.playNext();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "failed");
    r.controller.retryCompletion();
    for (let step = 0; step < 10; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").length, 1);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, "43");
    r.controller.destroy();
});

test("a failed Pick Another on the pre-end Shuffle card keeps the pick and says it failed (#1026)", async () => {
    const r = await shufflePreEnd(true);
    r.h.fake.script("/shuffles/sh1/skip", problem(500, "internal_error", "Unavailable"));
    r.controller.pickAnother();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(upNext(r).next?.contentId, "movie-2");
    assert.equal(upNext(r).shuffleActionError, "upNext.pickAnotherFailed");
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("with Auto-play off the pre-end Shuffle card counts nothing down; Keep Watching dismisses it and the end advances nothing (#1026)", async () => {
    const r = await shufflePreEnd(false);
    assert.equal(upNext(r).next?.contentId, "movie-2");
    assert.equal(upNext(r).countdown, undefined);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.upNext === undefined, "the card closes and playback goes on");
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(15000);
    assert.equal(r.h.fake.requests.some(request => request.path === "/shuffles/sh1/advance"), false);
    assert.equal(bodies(r.h, "/start").length, 1);
    assert.equal(completion(r).next?.contentId, "movie-2", "the finished card still offers the pick");
    r.controller.destroy();
});

test("Keep Watching on the pre-end Shuffle card with Auto-play on leaves the end without a countdown (#1026)", async () => {
    const r = await shufflePreEnd(true);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 12; step++) await r.h.clock.advance(15000);
    assert.equal(r.h.fake.requests.some(request => request.path === "/shuffles/sh1/advance"), false);
    assert.equal(completion(r).countdown, undefined);
    r.controller.destroy();
});

test("no pre-end card offers the next Shuffle pick while the pick has a later part (#1026)", async () => {
    const r = await shufflePreEnd(true, { parts: [{ ...PART_VERSIONS[0], duration_seconds: 7200 }, PART_VERSIONS[1] as Record<string, unknown>] });
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.upNext === undefined);
    assert.equal(shuffleReads(r), 0);
    r.controller.destroy();
});

// PlayerNextUpCompletionPolicy.isInPromptWindow (silo-apple b4da090b) has no window without a positive duration.
test("a plan with a zero duration opens no pre-end card (#1026)", async () => {
    const r = await autoplayRig(true);
    r.server.next.push({ durationSeconds: 0 });
    await playMovie(r, EPISODE);
    r.avplay.tick(100000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds === 0);
    assert.equal(view.upNext, undefined);
    r.controller.destroy();
});

test("with Up Next timing at the end no timed pre-end Shuffle card appears (#1026)", async () => {
    const r = await shufflePreEnd(true, { promptSeconds: 0 });
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.upNext === undefined);
    assert.equal(shuffleReads(r), 0);
    r.controller.destroy();
});

test("a Shuffle working out its next pick reads Up Next at Random over Picking at random, from the controller", async () => {
    const r = await rig();
    scriptParts(r, [PART_VERSIONS[0] as Record<string, unknown>]);
    const refresh = r.h.fake.hold("/shuffles/sh1");
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", current: { content_id: MOVIE.contentId }, next: { content_id: MOVIE.contentId } } });
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.method === "GET" && request.path === "/shuffles/sh1").length, 1, "the next pick is being read");
    assert.equal(completion(r).state, "resolving");
    assert.equal(completion(r).status, "upNext.headingShuffle", "Apple's statusLabel for a Shuffle, not Playing Next");
    assert.equal(completion(r).shuffle, true, "so the title reads Picking at random");
    refresh.release();
    r.controller.destroy();
});

test("a failed read of the pick's parts offers a retry that plays the next part, not the shuffle advance", async () => {
    const r = await rig();
    r.h.fake.script("/watch/movie-1", problem(500, "server_error", "Unavailable"));
    scriptParts(r);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "failed");
    assert.equal(completion(r).status, "upNext.headingFinished", "nothing follows: Apple's upNext.headingFinished");
    assert.equal(completion(r).failure, undefined, "the session ended; reading what follows failed");
    assert.equal(completion(r).shuffle, true, "the card words a Shuffle's end as Apple's does");
    r.controller.retryCompletion();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, "43");
    assert.equal(r.h.fake.requests.some(request => request.path === "/shuffles/sh1/advance"), false);
    r.controller.destroy();
});

// Apple's playShufflePart goes through beginFreshLoad(origin: .autoplay): a plain loading state, never the end screen.
test("the screens between a Shuffle pick's parts never show the completion screen", async () => {
    const r = await rig();
    scriptParts(r);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    const from = r.views.length;
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    const seen = r.views.slice(from);
    assert.equal(seen.some(view => view.phase === "completion"), false, JSON.stringify(seen.map(view => view.phase)));
    assert.equal(seen[0]?.phase, "loading");
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("a missing item at the between-parts read moves the Shuffle on instead of offering a retry", async () => {
    const r = await rig();
    r.h.fake.script("/watch/movie-1", problem(404, "not_found", "Unavailable"));
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", current: { content_id: MOVIE.contentId }, next: { content_id: MOVIE.contentId } } });
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.method === "GET" && request.path === "/shuffles/sh1").length, 1);
    assert.notEqual(completion(r).state, "failed");
    r.controller.destroy();
});

test("a finished part's stop reports its end position", async () => {
    const r = await rig();
    scriptParts(r);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    r.avplay.listener?.oncurrentplaytime(2999000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    const stop = only(playbackRequests(r.h).filter(request => request.method === "DELETE"));
    assert.equal(stop.body?.position, 2999);
    r.controller.destroy();
});

test("tearing down while the between-parts read is in flight paints nothing and sends nothing further", async () => {
    const r = await rig();
    scriptParts(r);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    const hold = r.h.fake.hold("/watch/movie-1");
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.ok(r.h.fake.requests.some(request => request.path === "/watch/movie-1"), "the read is in flight");
    r.controller.destroy();
    const viewsAfter = r.views.length;
    const requestsAfter = r.h.fake.requests.length;
    hold.release();
    await r.h.clock.advance(0);
    assert.equal(r.views.length, viewsAfter);
    assert.equal(r.h.fake.requests.length, requestsAfter);
});

// Apple's nextShufflePart is nil outside a Shuffle: a plain play of part 1 ends there.
test("a part played outside a Shuffle does not continue to the next part", async () => {
    const r = await rig();
    scriptParts(r);
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

function scriptAI(r: Rig, translate = true): void {
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: translate, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: true, limit: 5, used: 3, remaining: 2, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "fr" }, { value: "en" }, { value: "ja" }] } } } });
}

test("the AI Subtitles… menu lists languages from the file's tracks and a language starts the job its tracks call for", async () => {
    const r = await rig();
    scriptAI(r);
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "translate", source_index: 0, target_language: "fr", status: "running", progress: 0.25, progress_message: "Translating cues" } } });
    await playMovie(r);
    await r.h.clock.advance(0);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.deepEqual(view.tracks.aiMenu?.menu.suggested.map(row => [row.code, row.hint]), [["en", "subtitleSearch.originalLanguage"]], "the spoken language is suggested");
    assert.deepEqual(view.tracks.aiMenu?.menu.other.map(row => row.code), ["fr", "ja"]);
    assert.equal(view.tracks.aiMenu?.quota, undefined, "every language has a text track to translate, so none spends transcription quota");
    r.controller.startSubtitleAI("fr");
    await r.h.clock.advance(0);
    // An English text track is the translation source: the first one, by its server index.
    assert.deepEqual(only(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate")).body, { media_file_id: "42", kind: "translate", source_index: 0, source_language: "eng", target_language: "fr", start_position: 12.5 });
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.deepEqual(view.tracks.ai && { phase: view.tracks.ai.phase, progress: view.tracks.ai.progress }, { phase: "busy", progress: { percent: 25, message: "Translating cues" } });
    r.controller.startSubtitleAI("ja");
    assert.equal(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate").length, 1, "one job at a time");
    r.controller.destroy();
});

test("with translation off the spoken language is transcribed and any other language is not offered", async () => {
    const r = await rig();
    scriptAI(r, false);
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "running" } } });
    await playMovie(r);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.deepEqual(view.tracks.aiMenu?.menu.suggested.concat(view.tracks.aiMenu.menu.other).map(row => [row.code, row.disabled]), [["en", false], ["fr", true], ["ja", true]]);
    assert.equal(view.tracks.aiMenu?.quota, "3 of 5 used / month", "every language relies on transcription");
    r.controller.startSubtitleAI("fr");
    assert.equal(r.h.fake.requests.some(request => request.path === "/subtitles/ai/translate"), false, "a disabled row sends nothing");
    r.controller.startSubtitleAI("en");
    await r.h.clock.advance(0);
    assert.deepEqual(only(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate")).body, { media_file_id: "42", kind: "transcribe", source_index: 0, source_language: "", target_language: "", start_position: 12.5 });
    r.controller.destroy();
});

test("a plan with no selected audio index still transcribes the default audio, as Apple's server-default does", async () => {
    const r = await rig();
    scriptAI(r, false);
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "running" } } });
    // A packaged stream: an original file without the ordinal is a failed route (#507).
    r.server.next.push({ omitAudioIndex: true, delivery: "server_remux_hls" });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.startSubtitleAI("en");
    await r.h.clock.advance(0);
    assert.equal(only(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate")).body?.source_index, 0);
    r.controller.destroy();
});

test("completed AI subtitles resolve through fresh sync identities before selecting the returned track", async () => {
    const r = await rig();
    scriptAI(r, false);
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "completed", result_subtitle_id: "opaque-result" } } });
    // Sync is available: the first listing has the sidecar's key, the one after the replan also the AI result's.
    r.h.fake.script("/subtitles/sync/status", { status: 200, body: { revision: "r", state: "available", allowed: true, auto_sync: true, external: true } });
    const aiState = { key: "stored-opaque-result", media_file_id: "42", source: "downloaded", language: "en", format: "srt", label: "AI", timing: { offset_ms: 0, scale: 1 } };
    r.h.fake.script("/subtitles/42/sync", { status: 200, body: { subtitles: [{ ...aiState, key: "external-f903db1c5624c46c4a2c20f2fd8cd247fc0d46e6471c91d4ddb651ae4e039448", source: "external" }] } }, { status: 200, body: { subtitles: [aiState] } });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.startSubtitleAI("en");
    await r.h.clock.advance(0);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.ai?.results[0]?.label, "AI-transcribed");
    assert.equal(bodies(r.h, "/replan").length, 0, "job completion does not interrupt playback");
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.map((track, index) => index === 4 ? { ...track, sync_key: "stored-opaque-result" } : track) });
    r.server.next.push({}, { subtitle: 4, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nAI text" });
    const opens = r.avplay.urls.length;
    const closes = r.avplay.calls.filter((call) => call === "close").length;
    r.controller.selectAIResult("opaque-result");
    for (let step = 0; step < 5; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/replan").length, 2, "refresh then select server-returned identity");
    const selected = bodies(r.h, "/replan")[1]?.selected_tracks;
    assert.equal(typeof selected, "object");
    assert.deepEqual((selected as { subtitle: unknown }).subtitle, { id: "file:42:subtitle:4" });
    // Both answers only renew `st` on the open direct-play path. The old prepare/seek steps
    // waited on a reopen that the renewed token caused.
    assert.equal(r.avplay.urls.length, opens);
    assert.equal(r.avplay.calls.filter((call) => call === "close").length, closes);
    assert.equal(r.avplay.state, "PLAYING");
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.selectedSubtitleId, "file:42:subtitle:4");
    assert.equal(view.tracks.subtitles.find(track => track.id === "file:42:subtitle:4")?.label, "AI-transcribed");
    assert.equal(r.h.fake.requests.filter(request => request.path === "/subtitles/42/sync").length, 2, "the kept stream's new subtitle is listed for sync");
    assert.equal(view.tracks.syncTiming?.key, "stored-opaque-result");
    r.controller.destroy();
});

test("sidecar subtitles apply profile appearance and timing without blocking playback on failure", async () => {
    for (const fail of [false, true]) {
        const r = await rig();
        r.server.next.push({ subtitle: 0, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=synthetic", fail ? { status: 404 } : { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nHello" });
        r.h.fake.script("/settings/subtitle-appearance/effective", { status: 200, body: { profile_id: "p-owner", effective_value: JSON.stringify({ fontSize: "xxlarge", position: "top" }) } });
        r.h.fake.script("/settings/values/effective?keys=player.subtitle_sync_ms", { status: 200, body: { items: [{ key: "player.subtitle_sync_ms", value: 1000 }] } });
        await playMovie(r);
        r.avplay.tick(12500);
        let view = last(r.views);
        assert.ok(view.phase === "playing");
        assert.equal(view.captions?.text, "");
        r.avplay.tick(13500);
        view = last(r.views);
        assert.ok(view.phase === "playing");
        assert.equal(view.captions?.text, fail ? "" : "Hello");
        if (!fail) assert.equal(view.captions?.appearance.fontSize, "xxlarge");
        else {
            assert.equal(view.captions?.status, "failed");
            assert.ok(view.tracks.notices.includes("Subtitle data couldn’t be loaded. Turn subtitles off and on to retry."));
        }
        r.controller.destroy();
    }
});

test("a sidecar that ends early keeps its cues on screen, is refetched after 2 s and never shows the failure", async () => {
    const r = await rig();
    r.server.next.push({ subtitle: 0, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nFirst\n\n", cut: true });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nFirst\n\n00:20.000 --> 00:22.000\nSecond" });
    await playMovie(r);
    r.avplay.tick(13000);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "First", "the cues that arrived show while the file is fetched again");
    assert.equal(view.captions?.status, "ready");
    assert.ok(!view.tracks.notices.some(notice => /Subtitle data|Loading subtitles/.test(notice)));
    assert.equal(view.captions?.cueCount, 1);
    assert.equal(r.h.fake.requests.filter(request => request.path.startsWith("/captions")).length, 1);
    await r.h.clock.advance(2000);
    r.avplay.tick(21000);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "Second");
    assert.equal(view.captions?.cueCount, 2);
    assert.ok(!view.tracks.notices.some(notice => /Subtitle data|Loading subtitles/.test(notice)));
    assert.equal(r.h.fake.requests.filter(request => request.path.startsWith("/captions")).length, 2);
    r.controller.destroy();
});

test("an audio replan with the same subtitle artifact keeps cues and preferences without refetching", async () => {
    const r = await rig();
    const artifact = { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 };
    r.server.next.push({ subtitle: 0, subtitleArtifact: artifact }, { subtitle: 0, subtitleArtifact: artifact });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:30.000\nHello" });
    r.h.fake.script("/settings/subtitle-appearance/effective", { status: 200, body: { profile_id: "p-owner", effective_value: JSON.stringify({ fontSize: "xxlarge" }) } });
    await playMovie(r);
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path.includes("/replan")).length, 1);
    r.avplay.tick(13000);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "Hello");
    assert.equal(view.captions?.appearance.fontSize, "xxlarge");
    assert.equal(r.h.fake.requests.filter(request => request.path.startsWith("/captions")).length, 1);
    assert.equal(r.h.fake.requests.filter(request => request.path.startsWith("/settings/subtitle-appearance")).length, 1);
    r.controller.destroy();
});
const BOUNDED_IDENTIFIER =/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Rig {
    readonly h: Harness;
    readonly server: FakePlayback;
    readonly avplay: FakeAVPlay;
    readonly controller: PlaybackController;
    readonly exits: string[];
    readonly stops: string[];
    readonly errors: PlaybackError[];
    readonly views: PlaybackView[];
}

async function rig(profileId = "p-owner", origin?: string, probeScopeOrSpoilers?: unknown, resolutionCap?: PlaybackDeps["resolutionCap"], stillWatchingThreshold?: () => number, extra?: (h: Harness) => Partial<PlaybackDeps>): Promise<Rig> {
    const spoilers = typeof probeScopeOrSpoilers === "function" ? probeScopeOrSpoilers as () => EpisodeSpoilerSettings : undefined;
    const probeScope = typeof probeScopeOrSpoilers === "function" ? undefined : probeScopeOrSpoilers;
    const clock = new ManualClock();
    const h = await connected({ clock, fake: new FakeSilo(clock, undefined, origin) });
    await signIn(h);
    const owner = (await h.core.profiles.list()).find((profile) => profile.id === profileId);
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    if (owner.hasPin) assert.deepEqual(await h.core.profiles.verifyPin(owner.id, "2468"), { status: "verified" });
    const server = new FakePlayback(h.fake);
    const avplay = new FakeAVPlay();
    const exits: string[] = [];
    const stops: string[] = [];
    const errors: PlaybackError[] = [];
    let serial = 0;
    const controller = new PlaybackController({
        session: h.core.session,
        avplay,
        clock: h.clock,
        randomBytes: (bytes) => bytes.fill(++serial),
        device: { model: "QN55Q60AAFXZA", appVersion: "0.1.0", ...(probeScope === undefined ? {} : { probeScope }) },
        exits: {
            onBack: () => exits.push("back"),
            onEnd: (reason) => exits.push(`end:${reason}`),
            onError: (error) => {
                errors.push(error);
                exits.push(`error:${error.kind}`);
            },
            onStopAccepted: contentId => stops.push(contentId),
        },
        ...(spoilers === undefined ? {} : { spoilers }),
        ...(resolutionCap === undefined ? {} : { resolutionCap }),
        ...(stillWatchingThreshold === undefined ? {} : { stillWatchingThreshold }),
        ...extra?.(h),
    });
    const views: PlaybackView[] = [];
    controller.subscribe((view) => views.push(view));
    return { h, server, avplay, controller, exits, stops, errors, views };
}

function playbackRequests(h: Harness): RecordedRequest[] {
    return h.fake.requests.filter((request) => request.path.startsWith("/playback"));
}

/** "POST /playback/start", "DELETE /playback/S1" ... with session ids numbered by first use. */
function ops(h: Harness): string[] {
    const ids: string[] = [];
    return playbackRequests(h).map((request) => {
        const path = request.path.replace(/5e55\d{4}-0000-4000-8000-000000000000/, (id) => {
            if (ids.indexOf(id) === -1) {
                ids.push(id);
            }
            return `S${ids.indexOf(id) + 1}`;
        });
        return `${request.method} ${path}`;
    });
}

function bodies(h: Harness, suffix: string): Record<string, unknown>[] {
    return playbackRequests(h)
        .filter((request) => request.path.endsWith(suffix))
        .map((request) => request.body ?? {});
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

function sessionIds(server: FakePlayback): string[] {
    return [...server.sessions.keys()];
}

/**
 * playMovie with `setup` run after the start's own reads and before the first frame, where Up Next discovery begins (as Apple's lookup
 * starts once the item loads): a test that holds or fails a discovery read sets it up here.
 */
async function playMovieWith<T>(r: Rig, request: PlayRequest, setup: () => T): Promise<T> {
    r.controller.play(request);
    await r.h.clock.advance(0);
    const result = setup();
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PLAYING");
    return result;
}

/** Plays MOVIE to the playing state: start, prepare, resume seek, play. */
async function playMovie(r: Rig, request: PlayRequest = MOVIE): Promise<string> {
    r.controller.play(request);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PLAYING");
    const id = sessionIds(r.server).pop();
    assert.ok(id !== undefined);
    return id;
}

test("automatic skip undo starts after a six-second reanchor preparation", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.remainingRows = true;
    settings.profile().set("playback.intro_skip_mode", "always");
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
        { kind: "intro", start_seconds: 20, end_seconds: 60 },
    ] } }]);
    r.server.next.push({ timeline: { can_seek_anywhere: false } });
    await playMovie(r);
    r.avplay.tick(20000);
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "loading");
    await r.h.clock.advance(6000);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.undoSkipSeconds, 20);
    await r.h.clock.advance(4999);
    r.avplay.tick(61000);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.undoSkipSeconds, 20);
    // The player screen's skip timer owns the five seconds, as Apple's IntroSkipPrompt does; the controller holds the offer.
    await r.h.clock.advance(60000);
    r.avplay.tick(62000);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.undoSkipSeconds, 20);
    r.controller.destroy();
});

test("an automatic intro skip offers Watch Intro as the skip is issued, so the seek counts against its five seconds", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.remainingRows = true;
    settings.profile().set("playback.intro_skip_mode", "always");
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
        { kind: "intro", start_seconds: 20, end_seconds: 60 },
    ] } }]);
    await playMovie(r);
    r.avplay.tick(20000);
    assert.equal(r.avplay.calls.at(-1), "seekTo 60000");
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.undoSkipSeconds, 20, "offered while the seek is still in flight");
    r.avplay.finishSeek();
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.undoSkipSeconds, 20);
    r.controller.destroy();
});

test("a failed automatic skip seek offers no undo", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.remainingRows = true;
    settings.profile().set("playback.intro_skip_mode", "always");
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
        { kind: "intro", start_seconds: 20, end_seconds: 60 },
    ] } }]);
    await playMovie(r);
    r.avplay.tick(20000);
    r.avplay.finishSeek("UnknownError");
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.undoSkipSeconds, undefined);
    r.controller.destroy();
});

for (const kind of ["intro", "recap", "credits"]) test(`a scheduled file never offers or auto-skips ${kind} with all skips enabled`, async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.remainingRows = settings.recapRows = true;
    settings.profile().set(recapKey, true);
    settings.profile().set("playback.intro_skip_mode", "always");
    settings.profile().set("playback.auto_skip_credits", true);
    r.h.fake.script("/markers/files/42", { status: 200, body: { file_id: "42", marker_segments: [
        { kind: "intro", start_seconds: 20, end_seconds: 60 },
        { kind: "recap", start_seconds: 65, end_seconds: 85 },
        { kind: "credits", start_seconds: 90, end_seconds: 100 },
    ] } });
    await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
    await r.h.clock.advance(87500);
    assert.equal(r.h.fake.requests.filter(req => req.path === "/markers/files/42").length, 0);
    const before = r.avplay.calls.length;
    const position = kind === "intro" ? 20000 : kind === "recap" ? 70000 : 90000;
    r.avplay.tick(position);
    assert.deepEqual(r.avplay.calls.slice(before).filter(c => c.startsWith("seekTo")), []);
    assert.equal(r.avplay.positionMs, position);
    r.controller.destroy();
});

for (const change of ["audio", "subtitle", "refused"] as const) {
    test(`Go to live during a channel track change joins at settlement (${change})`, async () => {
        const r = await rig();
        const id = await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
        r.controller.setPaused(true);
        const held = r.h.fake.hold(`/playback/${id}/replan`);
        if (change === "refused") r.server.next.push({ terminal: "adaptation_unavailable" });
        if (change === "subtitle") r.controller.selectSubtitle("file:42:subtitle:3");
        else r.controller.selectAudio("file:42:audio:1");
        await r.h.clock.advance(2000);
        assert.equal(bodies(r.h, "/replan").length, 1);
        const before = r.avplay.calls.length;
        r.controller.goLive();
        assert.equal(r.avplay.calls.length, before);
        await r.h.clock.advance(4000);
        held.release();
        await r.h.clock.advance(0);
        if (change !== "refused") {
            r.avplay.finishPrepare();
            if (r.avplay.calls.at(-1) === "seekTo 12500") r.avplay.finishSeek();
            await r.h.clock.advance(0);
        }
        assert.equal(r.avplay.calls.slice(before).filter(c => c.startsWith("seekTo")).at(-1), "seekTo 18500");
        r.avplay.finishSeek();
        assert.equal(r.avplay.state, "PLAYING");
        r.controller.destroy();
    });
}

test("a channel hidden during a seek returns to where the seek was going", async () => {
    const r = await rig();
    await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
    await r.h.clock.advance(60000);
    assert.equal(r.controller.channelResume("a")?.position, 12.5);
    r.controller.seekToSeconds(20);
    assert.equal(r.controller.channelResume("a")?.position, 20, "in flight");
    r.controller.seekToSeconds(40);
    assert.equal(r.controller.channelResume("a")?.position, 40, "queued behind it");
    r.avplay.finishSeek();
    r.avplay.finishSeek();
    assert.equal(r.controller.channelResume("a")?.position, 40, "landed");
    r.controller.destroy();
});

test("a channel hidden while a seek reloads the stream returns to where the seek was going", async () => {
    const r = await rig();
    r.server.next.push({ timeline: { can_seek_anywhere: true, seek_window_end_seconds: 60 } });
    const id = await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
    await r.h.clock.advance(120000);
    r.server.next.push({ timeline: { can_seek_anywhere: true, source_start_seconds: 75 } });
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.seekToSeconds(75);
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, "/replan")).operation, "seek_reanchor");
    assert.equal(r.controller.channelResume("a")?.position, 75, "while the server answers");
    held.release();
    await r.h.clock.advance(0);
    assert.equal(r.controller.channelResume("a")?.position, 75, "while the new stream opens");
    r.controller.destroy();
});

test("Go to live while a channel seek is outstanding resumes at the live point", async () => {
    const r = await rig();
    await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
    await r.h.clock.advance(30000);
    r.controller.setPaused(true);
    r.controller.seekToSeconds(20);
    assert.equal(r.avplay.calls.at(-1), "seekTo 20000");
    r.controller.goLive();
    r.avplay.finishSeek();
    assert.equal(r.avplay.calls.filter(c => c.startsWith("seekTo")).at(-1), "seekTo 42500");
    r.avplay.finishSeek();
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("Go to live during a replacement load plays when the file is ready", async () => {
    const r = await rig();
    await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
    r.controller.setPaused(true);
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    assert.equal(r.avplay.pendingPrepares, 1);
    r.controller.goLive();
    r.avplay.finishPrepare();
    if (r.avplay.calls.at(-1)?.startsWith("seekTo")) r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

for (const refused of [false, true]) test(`a channel timeline seek during a track change lands and plays (${refused ? "refused" : "accepted"})`, async () => {
    const r = await rig();
    const id = await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
    r.controller.setPaused(true);
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    if (refused) r.server.next.push({ terminal: "adaptation_unavailable" });
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(2000);
    const before = r.avplay.calls.length;
    // The timeline commits its seek, then releases the pause it took while the viewer was choosing.
    r.controller.seekToSeconds(5);
    r.controller.setPaused(false);
    held.release();
    await r.h.clock.advance(0);
    if (!refused) {
        r.avplay.finishPrepare();
        if (r.avplay.calls.at(-1) === "seekTo 12500") r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.calls.slice(before).filter(c => c.startsWith("seekTo")).at(-1), "seekTo 5000");
    r.avplay.finishSeek();
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("Pause and a seek during a channel track change land paused at the new position, in either order", async () => {
    for (const [refused, pauseFirst] of [[true, true], [true, false], [false, true], [false, false]] as const) {
        const r = await rig();
        const id = await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
        const held = r.h.fake.hold(`/playback/${id}/replan`);
        if (refused) r.server.next.push({ terminal: "adaptation_unavailable" });
        r.controller.selectAudio("file:42:audio:1");
        await r.h.clock.advance(2000);
        if (pauseFirst) r.controller.setPaused(true);
        r.controller.seekToSeconds(5);
        if (!pauseFirst) r.controller.setPaused(true);
        held.release();
        await r.h.clock.advance(0);
        if (!refused) {
            r.avplay.finishPrepare();
            if (r.avplay.calls.at(-1) !== "seekTo 5000") r.avplay.finishSeek();
            assert.equal(r.avplay.state, "PAUSED", "the new stream starts paused, before the waiting seek lands");
            await r.h.clock.advance(0);
        }
        assert.equal(r.avplay.calls.filter(c => c.startsWith("seekTo")).at(-1), "seekTo 5000");
        r.avplay.finishSeek();
        assert.equal(r.avplay.state, "PAUSED");
        r.controller.destroy();
    }
});

test("skips pressed during a channel track change add up from the newest target", async () => {
    for (const first of ["skip", "live"] as const) {
        const r = await rig();
        const id = await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
        await r.h.clock.advance(60000);
        const held = r.h.fake.hold(`/playback/${id}/replan`);
        r.server.next.push({ terminal: "adaptation_unavailable" });
        r.controller.selectAudio("file:42:audio:1");
        await r.h.clock.advance(0);
        const before = r.avplay.calls.length;
        if (first === "skip") r.controller.seekBy(10);
        else r.controller.goLive();
        r.controller.seekBy(first === "skip" ? 10 : -10);
        held.release();
        await r.h.clock.advance(0);
        assert.deepEqual(r.avplay.calls.slice(before).filter(c => c.startsWith("seekTo")), [first === "skip" ? "seekTo 32500" : "seekTo 62500"]);
        r.controller.destroy();
    }
});

test("a 410 on a scheduled channel closes for the channel player, without a card", async () => {
    let channel: NonNullable<PlaybackDeps["channel"]>;
    const r = await rig("p-owner", undefined, undefined, undefined, undefined, h => {
        channel = { pause: undefined, aspect: "Fit", sleepTimer: new AudiobookSleepTimer(h.clock, () => {}, () => {}) };
        return { channel };
    });
    const id = await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
    r.server.endByAdmin(id);
    await r.h.clock.advance(10000);
    assert.equal(last(r.views).phase, "closed");
    assert.deepEqual(r.exits, ["end:ended_by_server"]);
    assert.equal(r.views.some(view => view.phase === "error"), false);
    r.controller.destroy();
});

for (const intent of ["live", "play", "live-then-pause"] as const) test(`a waiting channel skip keeps ${intent} during a track change`, async () => {
    let channel: NonNullable<PlaybackDeps["channel"]>;
    const r = await rig("p-owner", undefined, undefined, undefined, undefined, h => {
        channel = { pause: undefined, aspect: "Fit", sleepTimer: new AudiobookSleepTimer(h.clock, () => {}, () => {}) };
        return { channel };
    });
    const id = await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
    r.controller.setPaused(true);
    await r.h.clock.advance(60000);
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push({ terminal: "adaptation_unavailable" });
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    if (intent === "play") {
        r.controller.seekToSeconds(42);
        r.controller.setPaused(false);
    } else r.controller.goLive();
    r.controller.seekBy(-10);
    if (intent === "live-then-pause") r.controller.setPaused(true);
    const before = r.avplay.calls.length;
    held.release();
    await r.h.clock.advance(0);
    const paused = intent === "live-then-pause";
    assert.deepEqual(r.avplay.calls.slice(before).filter(c => c.startsWith("seekTo")), [intent === "play" ? "seekTo 32000" : "seekTo 62500"], "a pause decides how the skip lands, not whether it runs");
    r.avplay.finishSeek();
    assert.equal(r.avplay.state, paused ? "PAUSED" : "PLAYING");
    assert.equal(!!channel!.pause, paused);
    r.controller.destroy();
});

test("a newer channel seek changes the live target and a newer pause cancels playback during a track change", async () => {
    for (const latest of ["seek", "pause", "pause-subtitles"]) {
        const r = await rig();
        const id = await playMovie(r, { ...MOVIE, tvReceivedAt: r.h.clock.now() });
        if (latest === "seek") r.controller.setPaused(true);
        const held = r.h.fake.hold(`/playback/${id}/replan`);
        r.server.next.push({ terminal: "adaptation_unavailable" });
        if (latest === "pause-subtitles") r.controller.selectSubtitle("file:42:subtitle:3");
        else r.controller.selectAudio("file:42:audio:1");
        await r.h.clock.advance(2000);
        r.controller.goLive();
        if (latest === "seek") r.controller.seekToSeconds(5);
        else r.controller.setPaused(true);
        const before = r.avplay.calls.length;
        held.release();
        await r.h.clock.advance(0);
        assert.deepEqual(r.avplay.calls.slice(before).filter(c => c.startsWith("seekTo")), latest === "seek" ? ["seekTo 5000"] : []);
        if (latest === "seek") r.avplay.finishSeek();
        assert.equal(r.avplay.state, latest === "seek" ? "PLAYING" : "PAUSED");
        r.controller.destroy();
    }
});

const recapKey = "playback.auto_skip_recap";
function recapMarkers(fileId = "42", end = 45, start = 0): Reply {
    return { status: 200, body: { file_id: fileId, marker_segments: [
        { kind: "recap", start_seconds: start, end_seconds: end },
    ] } };
}

for (const mode of ["off", "TV override", "absent", "refused", "malformed"] as const) test(`Skip Recap stays manual when Auto-skip recaps is ${mode}`, async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = mode !== "absent";
    settings.profile().set(recapKey, mode !== "off");
    if (mode === "TV override") settings.device("p-owner", r.h.core.session.http.deviceId).set(recapKey, false);
    const path = operations.effectiveSettings([recapKey]).path;
    if (mode === "refused") r.h.fake.script(path, problem(403, "forbidden", "Unavailable"));
    if (mode === "malformed") settings.profile().set(recapKey, "true");
    r.h.fake.script("/markers/files/42", recapMarkers());
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    assert.equal(r.h.fake.requests.filter(q => q.path.includes(recapKey)).length, mode === "absent" ? 0 : 1);
    r.avplay.tick(2000);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.deepEqual(view.skipMarker, { kind: "recap", startSeconds: 0, endSeconds: 45 });
    const seeks = () => r.avplay.calls.filter(c => c.startsWith("seekTo"));
    assert.deepEqual(seeks(), []);
    r.controller.seekToSeconds(view.skipMarker.endSeconds);
    assert.deepEqual(seeks(), ["seekTo 45000"]);
    r.avplay.finishSeek();
    assert.equal(r.avplay.positionMs, 45000);
    r.controller.destroy();
});

test("Auto-skip recaps waits for playback, seeks once and resolves Skip Recap even on rewind", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers());
    const seeks = () => r.avplay.calls.filter(call => call.startsWith("seekTo"));
    r.controller.play({ ...MOVIE, startSeconds: 0 });
    await r.h.clock.advance(0);
    r.avplay.listener?.oncurrentplaytime(0);
    assert.deepEqual(seeks(), [], "no seek before the picture starts");
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.tick(0);
    assert.deepEqual(seeks(), ["seekTo 45000"]);
    r.avplay.finishSeek();
    r.controller.seekToSeconds(4);
    r.avplay.finishSeek();
    r.avplay.tick(5000);
    assert.deepEqual(seeks(), ["seekTo 45000", "seekTo 4000"]);
    for (const view of r.views) {
        if (view.phase !== "playing" && view.phase !== "paused") continue;
        assert.equal(view.skipMarker, undefined, "no manual offer before, during or after the automatic skip");
        assert.equal(view.undoSkipSeconds, undefined);
    }
    assert.equal(r.h.fake.requests.filter(q => q.path.includes(recapKey)).length, 1);
    r.controller.destroy();
});

test("a late recap read uses the current position without replacing a manual seek", async () => {
    for (const seeking of [false, true]) {
        const r = await rig();
        const settings = new FakeSettings(r.h.fake);
        settings.recapRows = true;
        settings.device("p-owner", r.h.core.session.http.deviceId).set(recapKey, true);
        r.h.fake.script("/markers/files/42", recapMarkers());
        const hold = r.h.fake.hold("/markers/files/42");
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        r.avplay.tick(3000);
        if (seeking) r.controller.seekToSeconds(60);
        hold.release();
        await r.h.clock.advance(0);
        const seeks = () => r.avplay.calls.filter(call => call.startsWith("seekTo"));
        assert.deepEqual(seeks(), [seeking ? "seekTo 60000" : "seekTo 45000"]);
        r.avplay.finishSeek();
        r.avplay.tick(60000);
        if (seeking) {
            assert.deepEqual(seeks(), ["seekTo 60000"], "no automatic seek queued behind the manual seek");
            r.avplay.tick(5000);
            assert.deepEqual(seeks(), ["seekTo 60000", "seekTo 45000"], "the busy visit did not consume the recap");
        }
        r.controller.destroy();
    }
});

test("a late recap read while suspended waits for playback to resume", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers());
    const hold = r.h.fake.hold("/markers/files/42");
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tick(3000);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.match(r.avplay.calls.at(-1) ?? "", /^restoreAsync /);
    hold.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), [], "a marker read does not seek while restoreAsync is pending");
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    r.avplay.tick(4000);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), ["seekTo 45000"]);
    r.controller.destroy();
});

test("a recap read does not skip a stream prepared while hidden", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers());
    const hold = r.h.fake.hold("/markers/files/42");
    r.controller.play({ ...MOVIE, startSeconds: 0 });
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    hold.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), [], "a suspended-ready stream does not seek while hidden");

    r.controller.restore();
    await r.h.clock.advance(0);
    r.avplay.tick(4000);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), ["seekTo 45000"]);
    r.controller.destroy();
});

test("a late recap read while paused waits for playback to resume", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers());
    const hold = r.h.fake.hold("/markers/files/42");
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.controller.setPaused(true);
    hold.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), [], "paused playback does not seek");

    r.controller.setPaused(false);
    r.avplay.tick(4000);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), ["seekTo 45000"]);
    r.controller.destroy();
});

test("a refused automatic recap seek can retry", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers());
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tick(0);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), ["seekTo 45000"]);
    r.avplay.finishSeek("InvalidStateError");
    r.avplay.tick(1000);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), ["seekTo 45000", "seekTo 45000"]);
    r.controller.destroy();
});

for (const first of ["replan", "progress"]) test(`an expired session retries the recap skip when the ${first} 404 arrives first`, async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers("42", 45, 10));
    r.server.next.push({ timeline: { can_seek_anywhere: false } });
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    await r.h.clock.advance(9900);
    r.server.sessions.delete(id);
    const replan = r.h.fake.hold(`/playback/${id}/replan`);
    const progress = r.h.fake.hold(`/playback/${id}/progress`);
    r.avplay.tick(10000);
    await r.h.clock.advance(100);
    const seek = only(bodies(r.h, "/replan"));
    assert.equal(seek.operation, "seek_reanchor");
    assert.equal(seek.position_seconds, 45);
    assert.equal(bodies(r.h, "/progress").length, 1);

    (first === "replan" ? replan : progress).release();
    await r.h.clock.advance(0);
    assert.deepEqual(bodies(r.h, "/start").map(body => body.start_position), [0, 10]);
    await finishReplacement(r);
    (first === "replan" ? progress : replan).release();
    await r.h.clock.advance(0);
    r.avplay.tick(14000);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), ["seekTo 10000", "seekTo 45000"]);
    r.avplay.finishSeek();
    assert.equal(r.avplay.positionMs, 45000);
    assert.equal(bodies(r.h, "/start").length, 2, "the late 404 cannot restart the replacement");
    r.controller.destroy();
});

test("a reanchored recap skip is not rolled back by a later failed seek", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers());
    r.server.next.push(
        { timeline: { can_seek_anywhere: false } },
        { timeline: { source_start_seconds: 45, player_start_seconds: 45, can_seek_anywhere: true } },
    );
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tick(0);
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, "/replan")).operation, "seek_reanchor");
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);

    r.controller.seekToSeconds(10);
    r.avplay.finishSeek("InvalidStateError");
    r.avplay.tick(5000);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), ["seekTo 45000", "seekTo 10000"], "the failed manual seek does not make the recap eligible again");
    r.controller.destroy();
});

for (const trigger of ["late marker read", "playback tick"]) test(`a ${trigger} cannot replace a manual seek with a recap skip during a subtitle switch`, async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers());
    const markers = trigger === "late marker read" ? r.h.fake.hold("/markers/files/42") : undefined;
    r.server.next.push({ timeline: { can_seek_anywhere: false } });
    const sessionId = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    const replan = r.h.fake.hold(`/playback/${sessionId}/replan`);
    if (markers) r.avplay.tick(3000);
    r.controller.selectSubtitle("file:42:subtitle:1");
    await r.h.clock.advance(0);
    r.controller.seekToSeconds(120);
    if (markers) markers.release();
    else r.avplay.tick(3000);
    await r.h.clock.advance(0);
    const seeks = () => r.avplay.calls.filter(call => call.startsWith("seekTo"));
    assert.deepEqual(seeks(), [], "the manual seek waits for the subtitle switch");
    replan.release();
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    assert.equal(r.avplay.positionMs, 120000);
    r.controller.seekToSeconds(3);
    r.avplay.finishSeek();
    r.avplay.tick(4000);
    assert.deepEqual(seeks(), ["seekTo 12500", "seekTo 120000", "seekTo 3000", "seekTo 45000"], "the deferred recap is still eligible on rewind");
    r.controller.destroy();
});

test("a manual rewind supersedes a queued recap skip without consuming it", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers("42", 45, 10));
    r.server.next.push(
        { timeline: { can_seek_anywhere: true, seek_window_end_seconds: 30 } },
        { timeline: { source_start_seconds: 3, player_start_seconds: 3, can_seek_anywhere: true } },
    );
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    const replan = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectSubtitle("file:42:subtitle:1");
    await r.h.clock.advance(0);
    r.avplay.tick(12000);
    const seeks = () => r.avplay.calls.filter(call => call.startsWith("seekTo"));
    assert.deepEqual(seeks(), [], "the recap end is outside the seek window");
    r.controller.seekToSeconds(3);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    replan.release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(r.avplay.positionMs, 3000);
    assert.deepEqual(seeks(), ["seekTo 3000"]);
    r.avplay.tick(14000);
    assert.deepEqual(seeks(), ["seekTo 3000", "seekTo 45000"], "re-entering the recap skips it");
    r.avplay.finishSeek();
    assert.equal(r.avplay.positionMs, 45000);
    r.controller.destroy();
});

test("a recap skip queued behind a subtitle switch settles after its reanchor", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.script("/markers/files/42", recapMarkers());
    r.server.next.push({ timeline: { can_seek_anywhere: false } });
    const sessionId = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    const replan = r.h.fake.hold(`/playback/${sessionId}/replan`);
    r.controller.selectSubtitle("file:42:subtitle:1");
    await r.h.clock.advance(0);
    r.avplay.tick(0);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), [], "the recap reanchor waits behind the subtitle switch");
    replan.release();
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.at(-1), "seekTo 45000", "the queued recap reanchor runs after the subtitle switch starts");
    r.avplay.finishSeek("InvalidStateError");
    r.avplay.tick(13_000);
    assert.deepEqual(r.avplay.calls.filter(call => call.startsWith("seekTo")), ["seekTo 12500", "seekTo 45000", "seekTo 45000"], "the failed queued reanchor releases the recap claim for retry");
    r.controller.destroy();
});

test("a recap stays skipped across file replans, but a new range or title skips again", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.recapRows = true;
    settings.profile().set(recapKey, true);
    r.h.fake.scripted.set("/markers/files/42", [recapMarkers(), recapMarkers(), recapMarkers("42", 48), recapMarkers("42", 48)]);
    r.h.fake.scripted.set("/markers/files/43", [recapMarkers("43"), recapMarkers("43")]);
    const availableQualities = [{ label: "720p", height: 720, bitrate_kbps: 3000, preserves_source: false }];
    r.server.next.push({ availableQualities });
    await playMovie(r);
    const visit = (expectedMs?: number): void => {
        r.controller.seekToSeconds(3);
        r.avplay.finishSeek();
        const before = r.avplay.calls.length;
        r.avplay.tick(4000);
        assert.deepEqual(r.avplay.calls.slice(before).filter(c => c.startsWith("seekTo")), expectedMs === undefined ? [] : [`seekTo ${expectedMs}`]);
        if (expectedMs !== undefined) r.avplay.finishSeek();
        r.avplay.tick(60000);
    };
    visit(45000);
    for (const [quality, file, target] of [
        ["720p", "43", 45000], ["auto", "42", undefined], ["720p", "43", undefined], ["auto", "42", 48000],
    ] as const) {
        r.server.next.push({ availableQualities, effectiveFileId: file });
        r.controller.selectQuality(quality);
        await r.h.clock.advance(0);
        r.avplay.finishPrepare();
        await r.h.clock.advance(0);
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
        assert.equal(r.avplay.state, "PLAYING");
        visit(target);
    }
    assert.deepEqual(r.h.fake.requests.filter(q => q.path.startsWith("/markers/")).map(q => q.path),
        ["42", "43", "42", "43", "42"].map(id => `/markers/files/${id}`));
    r.server.items.set("movie-2", ["42"]);
    await playMovie(r, { ...MOVIE, contentId: "movie-2", title: "Another movie" });
    visit(48000);
    r.controller.destroy();
});

test("intro and credits settings control markers and automatic skips can be undone", async () => {
    for (const mode of ["never", "ask", "always"] as const) {
        const r = await rig();
        const settings = new FakeSettings(r.h.fake);
        settings.remainingRows = true;
        settings.profile().set("playback.intro_skip_mode", mode);
        settings.profile().set("playback.auto_skip_credits", true);
        r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
            { kind: "intro", start_seconds: 20, end_seconds: 60 },
            { kind: "credits", start_seconds: 90, end_seconds: 100 },
        ] } }]);
        await playMovie(r);
        r.avplay.tick(20000);
        let view = last(r.views);
        assert.ok(view.phase === "playing");
        if (mode === "always") {
            assert.equal(r.avplay.calls.at(-1), "seekTo 60000");
            r.avplay.finishSeek();
            view = last(r.views);
            assert.ok(view.phase === "playing");
            assert.equal(view.undoSkipSeconds, 20);
            r.controller.seekToSeconds(20);
            r.avplay.finishSeek();
            r.avplay.tick(21000);
            assert.equal(r.avplay.positionMs, 21000);
        } else assert.equal(view.skipMarker?.kind, mode === "ask" ? "intro" : undefined);
        r.avplay.tick(90000);
        assert.equal(r.avplay.calls.at(-1), "seekTo 100000");
        r.avplay.finishSeek();
        r.controller.destroy();
    }
});

test("an automatic credits skip offers no undo, as on Apple TV", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.remainingRows = true;
    settings.profile().set("playback.auto_skip_credits", true);
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
        { kind: "credits", start_seconds: 90, end_seconds: 100 },
    ] } }]);
    await playMovie(r);
    r.avplay.tick(90000);
    assert.equal(r.avplay.calls.at(-1), "seekTo 100000");
    r.avplay.finishSeek();
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.undoSkipSeconds, undefined);
    r.controller.destroy();
});

// #795: Skip Credits reaching within 0.5 s of EOF opens Up Next with a fixed 10 s countdown over playing credits
// instead of seeking to EOF (silo-apple d315ef9c PlayerViewModel.performCreditsSkip / presentNextUpOverCredits).
async function creditsAutoplayRig(enabled: boolean, autoSkipCredits = true) {
    const r = await episodeRig();
    const settings = new FakeSettings(r.h.fake);
    settings.remainingRows = true;
    settings.overrides.set("playback.auto_play_next", enabled);
    settings.profile().set("playback.auto_skip_credits", autoSkipCredits);
    return { ...r, settings };
}

test("auto-skipping credits that run to EOF opens Up Next with a fixed 10 s countdown, does not seek to EOF, and plays next after 10 s (#795)", async () => {
    const r = await creditsAutoplayRig(true);
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
        { kind: "credits", start_seconds: 7140, end_seconds: 7200 },
    ] } }]);
    await playMovie(r, EPISODE);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    const seeksBefore = r.avplay.calls.filter(call => call.startsWith("seekTo")).length;
    r.avplay.tick(7140_000);
    const view = last(r.views);
    assert.ok(view.phase === "playing", "video keeps playing over credits");
    assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo")).length, seeksBefore, "no seek to EOF");
    assert.equal(view.upNext?.countdown, 10);
    assert.equal(view.upNext?.countdownTotal, 10);
    await r.h.clock.advance(9000);
    assert.equal(bodies(r.h, "/start").length, 1, "still counting down at 9 s");
    await r.h.clock.advance(1000);
    for (let step = 0; step < 8; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "next episode plays after 10 s");
    r.controller.destroy();
});

test("credits skip under an already-open pre-end prompt switches its countdown to a fixed 10 s, and manual Skip Credits does too (#795)", async () => {
    const r = await creditsAutoplayRig(true);
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
        { kind: "credits", start_seconds: 7175, end_seconds: 7200 },
    ] } }]);
    await playMovie(r, EPISODE);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.avplay.tick(7172_000);
    let view = last(r.views);
    assert.ok(view.phase === "playing" && view.upNext !== undefined, "pre-end prompt opens first");
    assert.equal(view.upNext.countdown, 28);
    assert.equal(view.upNext.countdownTotal, 30);
    r.avplay.tick(7175_000);
    view = last(r.views);
    assert.ok(view.phase === "playing" && view.upNext !== undefined);
    assert.equal(view.upNext.countdown, 10, "switches open prompt to fixed 10 s countdown");
    assert.equal(view.upNext.countdownTotal, 10);
    r.controller.destroy();

    // Manual Skip Credits pill reaching EOF opens Up Next with fixed 10 s countdown without seeking.
    const manual = await creditsAutoplayRig(true, false);
    await playMovie(manual, EPISODE);
    for (let step = 0; step < 6; step++) await manual.h.clock.advance(0);
    const seeksBefore = manual.avplay.calls.filter(call => call.startsWith("seekTo")).length;
    manual.controller.skipCredits(7200);
    const manualView = last(manual.views);
    assert.ok(manualView.phase === "playing" && manualView.upNext !== undefined);
    assert.equal(manual.avplay.calls.filter(call => call.startsWith("seekTo")).length, seeksBefore, "manual Skip Credits does not seek to EOF");
    assert.equal(manualView.upNext.countdown, 10);
    assert.equal(manualView.upNext.countdownTotal, 10);
    // Natural EOF 5 s after Skip Credits preserves the remaining 5 s instead of advancing early.
    await manual.h.clock.advance(5000);
    manual.avplay.listener?.onstreamcompleted();
    await manual.h.clock.advance(0);
    assert.equal(bodies(manual.h, "/start").length, 1, "EOF after 5 s must not start next episode early");
    assert.equal(completion(manual).countdown, 5, "remaining 5 s of the fixed 10 s credits countdown carry over");
    await manual.h.clock.advance(5000);
    assert.equal(bodies(manual.h, "/start").length, 2, "next episode starts once the full 10 s elapses");
    manual.controller.destroy();
});

test("credits skip to EOF respects Auto-play off, Watch Party, and pending shuffle parts (#795)", async () => {
    // Auto-play off: Up Next opens over credits with no countdown and does not advance.
    {
        const r = await creditsAutoplayRig(false);
        r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
            { kind: "credits", start_seconds: 7140, end_seconds: 7200 },
        ] } }]);
        await playMovie(r, EPISODE);
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        r.avplay.tick(7140_000);
        const view = last(r.views);
        assert.ok(view.phase === "playing" && view.upNext !== undefined, "Up Next still opens with Auto-play off");
        assert.equal(view.upNext.countdown, undefined, "no countdown when Auto-play is off");
        await r.h.clock.advance(15_000);
        assert.equal(bodies(r.h, "/start").length, 1, "never auto-plays with Auto-play off");
        r.controller.destroy();
    }
    // Watch Party keeps today's seek path.
    {
        const r = await creditsAutoplayRig(true);
        r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
            { kind: "credits", start_seconds: 7140, end_seconds: 7200 },
        ] } }]);
        await playMovie(r, { ...EPISODE, watchParty: true });
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        r.avplay.tick(7140_000);
        assert.equal(r.avplay.calls.at(-1), "seekTo 7200000", "Watch Party seeks as before");
        r.controller.destroy();
    }
    // Shuffle (including multi-part) keeps today's seek path.
    {
        const r = await creditsAutoplayRig(true);
        r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
            { kind: "credits", start_seconds: 7140, end_seconds: 7200 },
        ] } }]);
        scriptParts(r, [{ file_id: "42", duration_seconds: 7200, presentation_group_key: "g", presentation_part_index: 1 }, { file_id: "43", duration_seconds: 7200, presentation_group_key: "g", presentation_part_index: 2 }]);
        await playMovie(r, { ...MOVIE, shuffleId: "sh1" });
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        r.avplay.tick(7140_000);
        assert.equal(r.avplay.calls.at(-1), "seekTo 7200000", "shuffle with pending part seeks as before");
        r.controller.destroy();
    }
});

test("seeking back out of credits cancels the fixed 10 s countdown, closes Up Next, and reports the rewound position (#795)", async () => {
    const r = await creditsAutoplayRig(true);
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
        { kind: "credits", start_seconds: 7140, end_seconds: 7200 },
    ] } }]);
    await playMovie(r, EPISODE);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.avplay.tick(7140_000);
    let view = last(r.views);
    assert.ok(view.phase === "playing" && view.upNext?.countdown === 10, "credits countdown started");
    r.controller.seekToSeconds(7020);
    r.avplay.finishSeek();
    view = last(r.views);
    assert.ok(view.phase === "playing" && view.upNext === undefined, "rewinding out of credits closes Up Next");
    await r.h.clock.advance(15_000);
    assert.equal(bodies(r.h, "/start").length, 1, "cancelled credits countdown never starts the next episode");
    const lastProgress = bodies(r.h, "/progress").at(-1);
    assert.equal(lastProgress?.position, 7020, "progress reports the rewound position instead of duration");
    r.controller.destroy();
});

test("opening Up Next over credits retries failed first-frame discovery and preserves countdown expiry across connection recovery (#795)", async () => {
    // 1. Failed first-frame next-episode lookup is retried when credits open Up Next.
    {
        const r = await creditsAutoplayRig(true);
        r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
            { kind: "credits", start_seconds: 7140, end_seconds: 7200 },
        ] } }]);
        r.h.fake.script("/catalog/series/series-1/seasons", problem(503, "unavailable", "Busy"));
        await playMovie(r, EPISODE);
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        r.avplay.tick(7140_000);
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        const view = last(r.views);
        assert.ok(view.phase === "playing" && view.upNext?.next !== undefined && view.upNext.countdown === 10, "credits open retries failed first-frame lookup and starts countdown");
        await r.h.clock.advance(10_000);
        for (let step = 0; step < 8; step++) await r.h.clock.advance(0);
        assert.equal(bodies(r.h, "/start").length, 2, "retried credits discovery advances after 10 s");
        r.controller.destroy();
    }
    // 2. Countdown expiry during connection recovery still starts the next episode once recovery resumes playback.
    {
        const r = await creditsAutoplayRig(true);
        r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
            { kind: "credits", start_seconds: 7140, end_seconds: 7200 },
        ] } }]);
        await playMovie(r, EPISODE);
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        r.avplay.tick(7140_000);
        assert.ok(last(r.views).phase === "playing");
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await r.h.clock.advance(12_000);
        assert.equal(last(r.views).phase, "loading", "still recovering when credits countdown expires");
        r.avplay.finishPrepare();
        r.avplay.finishSeek();
        for (let step = 0; step < 8; step++) await r.h.clock.advance(0);
        assert.equal(bodies(r.h, "/start").length, 2, "recovery resumption honours the expired credits countdown");
        r.controller.destroy();
    }
});

test("Skip automatically never offers Skip Intro, even after Watch Intro returns to the intro", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.remainingRows = true;
    settings.profile().set("playback.intro_skip_mode", "always");
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
        { kind: "intro", start_seconds: 20, end_seconds: 60 },
    ] } }]);
    await playMovie(r);
    r.avplay.tick(20000);
    r.avplay.finishSeek();
    r.controller.seekToSeconds(20);
    r.avplay.finishSeek();
    r.avplay.tick(21000);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.skipMarker, undefined);
    r.controller.destroy();
});

test("effective file markers follow source time and cannot replace an in-flight manual seek", async () => {
    const r = await rig();
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: {
        file_id: "42", marker_segments: [
            { kind: "recap", start_seconds: 0, end_seconds: 15 },
            { kind: "intro", start_seconds: 20, end_seconds: 60 },
            { kind: "preview", start_seconds: 70, end_seconds: 80 },
            { kind: "credits", start_seconds: 90, end_seconds: 100 },
        ],
    } }]);
    await playMovie(r);
    const loadedView = last(r.views);
    assert.ok(loadedView.phase === "playing");
    assert.deepEqual(loadedView.markers, [
        { kind: "recap", startSeconds: 0, endSeconds: 15 },
        { kind: "intro", startSeconds: 20, endSeconds: 60 },
        { kind: "preview", startSeconds: 70, endSeconds: 80 },
        { kind: "credits", startSeconds: 90, endSeconds: 100 },
    ]);
    for (const [seconds, kind] of [[12.5, "recap"], [15, undefined], [20, "intro"], [60, undefined], [75, undefined], [90, "credits"], [100, undefined]] as const) {
        r.avplay.tick(seconds * 1000);
        const view = last(r.views);
        assert.ok(view.phase === "playing");
        assert.equal(view.skipMarker?.kind, kind);
    }
    r.avplay.tick(25000);
    r.controller.seekToSeconds(80);
    r.controller.seekToSeconds(60);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 80000");
    r.avplay.finishSeek();
    assert.equal(r.avplay.positionMs, 80000);
    assert.equal(r.h.fake.requests.filter(request => request.path.startsWith("/markers/")).length, 1);
    r.controller.destroy();
});

test("failed markers are optional and a late response cannot escape a closed attempt", async () => {
    for (const late of [false, true]) {
        const r = await rig();
        r.h.fake.scripted.set("/markers/files/42", [{ status: late ? 200 : 404, body: late ? {
            file_id: "42", marker_segments: [{ kind: "intro", start_seconds: 0, end_seconds: 60 }],
        } : {} }]);
        const hold = late ? r.h.fake.hold("/markers/files/42", true) : undefined;
        await playMovie(r);
        const view = last(r.views);
        assert.ok(view.phase === "playing");
        assert.equal(view.skipMarker, undefined);
        assert.deepEqual(r.errors, []);
        r.controller.destroy();
        const count = r.views.length;
        hold?.release();
        await r.h.clock.advance(0);
        assert.equal(r.views.length, count);
    }
});

test("supported seek defaults are 10/30 and unbatched discovery uses legal single reads", async () => {
    for (const batched of [true, false]) {
        const r = await rig();
        const settings = new FakeSettings(r.h.fake);
        settings.supportsBatchedEffective = batched;
        try {
            await playMovie(r);
            const view = last(r.views);
            assert.ok(view.phase === "playing");
            assert.deepEqual(view.seekIntervals, { backward: 10, forward: 30 });
            const reads = r.h.fake.requests.filter(request => request.path.startsWith("/settings/values/effective?"));
            assert.equal(reads.length, batched ? 2 : 4);
            if (!batched) assert.ok(reads.every(request => new URL(request.path, "https://fake.invalid").searchParams.getAll("keys").length === 1));
            assert.ok(reads.every(request => request.headers["x-profile-id"] === "p-owner"));
        } finally { r.controller.destroy(); }
    }
});

test("confirmed 15/45 deltas clamp in the real controller at zero and source duration", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.profile().set(SEEK_BACK_KEY, 15);
    settings.profile().set(SEEK_FORWARD_KEY, 45);
    r.server.next.push({ durationSeconds: 200 });
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 5 });
        r.avplay.tick(5000);
        r.controller.seekBy(-15);
        assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 0");
        r.avplay.finishSeek();
        r.avplay.tick(190000);
        r.controller.seekBy(45);
        assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 200000");
        r.avplay.finishSeek();
    } finally { r.controller.destroy(); }
});

test("unsupported seek contracts keep legacy 10/10 without requesting unknown keys", async () => {
    for (const unsupported of ["revision8", "denied", "missing", "profile_client", "integer", "enum20", "future-member", "missing-capability", "denied-capability"] as const) {
        const r = await rig();
        const settings = new FakeSettings(r.h.fake);
        if (unsupported === "revision8") settings.revision = 8;
        if (unsupported === "denied") settings.allowed = false;
        if (unsupported === "missing-capability" || unsupported === "denied-capability") r.h.fake.script("/settings/contract/capabilities", problem(unsupported === "missing-capability" ? 404 : 403, "not_available", "Unavailable"));
        const contract = fixture("settings_contract_ok");
        assert.ok(Array.isArray(contract.definitions));
        contract.definitions = contract.definitions.flatMap(def => {
            if (def.key !== SEEK_FORWARD_KEY) return [def];
            if (unsupported === "missing") return [];
            if (unsupported === "profile_client") return [{ ...def, allowed_scopes: ["profile_client"] }];
            if (unsupported === "integer") return [{ ...def, value_schema: { type: "integer", minimum: 5, maximum: 90 } }];
            if (unsupported === "enum20") return [{ ...def, value_schema: { type: "enum", values: [{ value: 20, label: "20 seconds" }] } }];
            if (unsupported === "future-member") return [{ ...def, value_schema: { type: "enum", values: [5, 10, 15, 30, 45, 60, 90].map(value => ({ value, label: `${value} seconds`, introduced_in: value === 45 ? 25 : 9 })) } }];
            return [def];
        });
        r.h.fake.script("/settings/contract", { status: 200, body: contract });
        try {
            await playMovie(r);
            const view = last(r.views);
            assert.ok(view.phase === "playing", unsupported);
            assert.deepEqual(view.seekIntervals, { backward: 10, forward: 10 });
            assert.equal(r.h.fake.requests.filter(request => request.path.startsWith("/settings/values") && request.path.includes("player.video_skip")).length, 0, unsupported);
        } finally { r.controller.destroy(); }
    }
});

test("supported seek read failures and malformed/missing/duplicate rows fail visibly and Retry re-reads", async () => {
    const path = operations.effectiveSettings(SEEK_KEYS).path;
    const row = (key: string, value: unknown) => ({ key, value, source: "profile", definition_revision: 24 });
    const valid = row(SEEK_BACK_KEY, 15);
    for (const items of [[], [valid], [valid, valid, row(SEEK_FORWARD_KEY, 45)], ...[null, "15", 15.5, 20, false].map(value => [row(SEEK_BACK_KEY, value), row(SEEK_FORWARD_KEY, 45)])]) {
        const r = await rig();
        new FakeSettings(r.h.fake);
        r.h.fake.script(path, { status: 200, body: { revision: 24, items } });
        try {
            r.controller.play(MOVIE);
            await r.h.clock.advance(0);
            const view = last(r.views);
            assert.ok(view.phase === "error");
            assert.equal(view.error.kind, "settings");
            assert.equal(bodies(r.h, "/start").length, 0);
            assert.equal(r.avplay.urls.length, 0);
            r.controller.retrySettings();
            await r.h.clock.advance(0);
            assert.equal(bodies(r.h, "/start").length, 1);
        } finally { r.controller.destroy(); }
    }
    for (const path of ["/settings/contract/capabilities", "/settings/contract", operations.effectiveSettings(SEEK_KEYS).path]) {
        const r = await rig();
        new FakeSettings(r.h.fake);
        r.h.fake.script(path, ...Array.from({ length: 3 }, () => problem(503, "unavailable", "Unavailable")));
        r.controller.play(MOVIE);
        await r.h.clock.advance(5000);
        assert.equal(last(r.views).phase, "error");
        assert.equal(bodies(r.h, "/start").length, 0);
        r.controller.destroy();
    }
});

test("profile and attempt replacement discard held seek answers before any old start", async () => {
    for (const replacement of ["profile", "attempt", "back"] as const) {
        const r = await rig();
        const settings = new FakeSettings(r.h.fake);
        settings.profile().set(SEEK_BACK_KEY, 15);
        settings.profile().set(SEEK_FORWARD_KEY, 45);
        const path = operations.effectiveSettings(SEEK_KEYS).path;
        const hold = r.h.fake.hold(path, true);
        r.controller.play(MOVIE);
        await r.h.clock.advance(0);
        assert.equal(last(r.views).phase, "loading");
        if (replacement === "profile") {
            const profiles = await r.h.core.profiles.list();
            const kid = profiles.find(profile => profile.id === "p-kid");
            assert.ok(kid);
            r.h.core.profiles.select(kid);
            await r.h.core.profiles.verifyPin(kid.id, "2468");
            settings.profile(kid.id).set(SEEK_FORWARD_KEY, 60);
            r.controller.play(MOVIE);
        } else if (replacement === "attempt") {
            settings.profile().set(SEEK_FORWARD_KEY, 90);
            r.controller.play(MOVIE);
        } else r.controller.back();
        await r.h.clock.advance(0);
        hold.release();
        await r.h.clock.advance(0);
        assert.equal(bodies(r.h, "/start").length, replacement === "back" ? 0 : 1);
        if (replacement !== "back") {
            r.avplay.finishPrepare();
            r.avplay.finishSeek();
            const view = last(r.views);
            assert.ok(view.phase === "playing");
            assert.deepEqual(view.seekIntervals, replacement === "profile" ? { backward: 10, forward: 60 } : { backward: 15, forward: 90 });
        }
        r.controller.destroy();
    }
});

test("explicit pause and play are idempotent and leave pending seeks alone", async () => {
    const r = await rig();
    await playMovie(r);
    assert.equal(typeof r.controller.setPaused, "function");
    const before = r.avplay.calls.length;
    r.controller.setPaused(false);
    r.controller.setPaused(true);
    r.controller.setPaused(true);
    r.controller.setPaused(false);
    assert.deepEqual(r.avplay.calls.slice(before), ["pause", "play"]);
    r.controller.seekBy(10);
    r.controller.setPaused(true);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 22500");
    r.avplay.finishSeek();
    r.controller.destroy();
});

test("a pending scrub resume publishes the latest transport command, including another Pause", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.setPaused(true);
    r.controller.seekToSeconds(45);
    r.controller.setPaused(false);
    const pending = last(r.views);
    assert.ok(pending.phase === "paused");
    assert.equal(pending.resumePending, true);
    const count = pending.transportCommandCount;
    assert.equal(count, 2);
    r.controller.setPaused(true);
    r.controller.setPaused(true);
    const paused = last(r.views);
    assert.ok(paused.phase === "paused");
    assert.equal(paused.resumePending, false);
    assert.equal(paused.transportCommandCount, 4);
    r.avplay.finishSeek();
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.destroy();
});

for (const newerPause of [false, true]) test(`a committed scrub queues its target and latest intent behind a pending seek (${newerPause})`, async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.setPaused(true);
    r.controller.seekToSeconds(45);
    r.controller.setPaused(false);
    r.controller.setPaused(true);
    const calls = r.avplay.calls.length;
    r.controller.seekToSeconds(60);
    r.controller.seekToSeconds(75);
    r.controller.setPaused(false);
    if (newerPause) r.controller.setPaused(true);
    assert.equal(r.avplay.calls.length, calls);
    r.avplay.finishSeek();
    assert.equal(r.avplay.calls.at(-1), "seekTo 75000");
    assert.equal(r.avplay.state, "PAUSED");
    r.avplay.finishSeek();
    assert.equal(r.avplay.positionMs, 75000);
    assert.equal(r.avplay.state, newerPause ? "PAUSED" : "PLAYING");
    r.controller.destroy();
});

for (const ending of ["back", "destroy", "suspend"] as const) test(`${ending} discards a scrub target queued behind a pending seek`, async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.seekToSeconds(45);
    r.controller.seekToSeconds(75);
    const calls = r.avplay.calls.length;
    r.controller[ending]();
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.slice(calls), [ending === "suspend" ? "suspend" : "close"]);
    assert.equal(r.avplay.state, ending === "suspend" ? "PLAYING" : "NONE");
    r.controller.destroy();
});

test("a queued scrub reanchor records resume without playing the outgoing stream", async () => {
    const r = await rig();
    r.server.next.push({ timeline: { can_seek_anywhere: true, seek_window_end_seconds: 60 } });
    await playMovie(r);
    r.controller.setPaused(true);
    r.controller.seekToSeconds(45);
    r.controller.seekToSeconds(75);
    r.controller.setPaused(false);
    const plays = r.avplay.calls.filter(call => call === "play").length;
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call === "play").length, plays);
    assert.equal(only(bodies(r.h, "/replan")).operation, "seek_reanchor");
    r.avplay.finishPrepare();
    r.avplay.finishSeek();
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("a resume asked for during an in-flight seek plays once that seek settles", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.setPaused(true);
    assert.equal(last(r.views).phase, "paused");
    r.controller.seekToSeconds(45);
    r.controller.setPaused(false);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 45000");
    assert.equal(r.avplay.state, "PAUSED");
    r.avplay.finishSeek();
    assert.equal(r.avplay.state, "PLAYING");
    const view = last(r.views);
    assert.equal(view.phase, "playing");
    assert.equal(view.phase === "playing" ? view.positionSeconds : undefined, 45);
    r.controller.destroy();
});

test("the latest pause request wins while a local seek is pending", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.setPaused(true);
    r.controller.seekToSeconds(45);
    r.controller.setPaused(false);
    r.controller.setPaused(true);
    r.avplay.finishSeek();
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.seekToSeconds(60);
    r.controller.togglePause();
    r.controller.togglePause();
    r.avplay.finishSeek();
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.destroy();
});

test("committing an absolute source seek does not drift with live progress", async () => {
    const r = await rig();
    await playMovie(r);
    assert.equal(typeof r.controller.seekToSeconds, "function");
    r.avplay.tick(30000);
    r.controller.seekToSeconds(45);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 45000");
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.equal(view.phase === "playing" ? view.positionSeconds : -1, 45);
    r.controller.destroy();
});

test("a start sends the v3 body under the active profile and plays the server's URL from the resume point", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    assert.equal(last(r.views).phase, "loading");
    await r.h.clock.advance(0);
    assert.deepEqual(ops(r.h), ["GET /playback/capabilities", "POST /playback/start"]);

    const start = only(playbackRequests(r.h).filter((request) => request.path === "/playback/start"));
    assert.equal(start.headers["x-profile-id"], "p-owner");
    const body = start.body ?? {};
    assert.equal(body.installation_id, r.server.installationId);
    assert.equal(body.protocol_version, 3);
    assert.equal(body.file_id, "42");
    assert.equal(body.profile_id, "p-owner");
    assert.equal(body.start_position, 12.5);
    assert.equal("audio_track_id" in body, false, "automatic starts leave audio selection to the server preference");
    assert.equal("audio_track_index" in body, false);
    assert.match(String(body.playback_attempt_id), BOUNDED_IDENTIFIER);
    const capabilities = JSON.stringify(body.client_capabilities);
    assert.ok(!capabilities.includes("dts"), "no DTS claim on Samsung TVs");
    assert.doesNotMatch(capabilities, /truehd|flac|pcm/i, "no lossless claim: AVPlay lists no TrueHD decoder and the server has no lossless target");
    assert.match(capabilities, /"codecs_audio":\["aac","ac3","eac3","mp3"\]/);
    assert.match(capabilities, /"video_evidence":"declared"/);
    assert.match(JSON.stringify(body.client_playback_context), /"audio_passthrough_codecs":\[\]/);

    const id = only(sessionIds(r.server));
    const token = start.headers.authorization?.replace(/^Bearer /, "") ?? "";
    // The plan's URL byte-for-byte, with the account bearer appended as the media-element `token`.
    assert.equal(r.avplay.urls.length, 1);
    assert.match(r.avplay.urls[0] ?? "", new RegExp(`^${r.h.fake.origin}/api/v2/stream/${id}\\?st=signed-\\d+&token=${token}$`));
    // close() is allowed in every state and releases anything a previous transport held.
    assert.deepEqual(r.avplay.calls, ["close", `open ${r.avplay.urls[0]}`, "prepareAsync"]);

    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.slice(3), ["seekTo 12500"], "seeks to player_start before playing; nothing else during the seek");
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.slice(4), ["play", "getTotalTrackInfo", "getCurrentStreamInfo"], "the plan's audio ordinal already plays, so nothing is switched");
    const view = last(r.views);
    assert.equal(view.phase, "playing");
    assert.equal(view.phase === "playing" ? view.positionSeconds : -1, 12.5);
    assert.equal(view.phase === "playing" ? view.durationSeconds : -1, 7200);
    assert.deepEqual(r.exits, []);
});

test("a plain-HTTP server's own stream plays with its token, as on the Apple TV app", async () => {
    const r = await rig("p-owner", "http://192.168.1.20:8091");
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const id = only(sessionIds(r.server));
    assert.equal(r.avplay.urls.length, 1);
    assert.match(r.avplay.urls[0] ?? "", new RegExp(`^http://192\\.168\\.1\\.20:8091/api/v2/stream/${id}\\?st=signed-\\d+&token=`));
    assert.deepEqual(r.exits, []);
});

test("without a start position the server chooses the resume point", async () => {
    const r = await rig();
    r.controller.play({ ...MOVIE, startSeconds: undefined });
    await r.h.clock.advance(0);
    const body = only(bodies(r.h, "/start"));
    assert.equal("start_position" in body, false);
});

test("Back while the start is answering never plays; the late session is stopped, never reported", async () => {
    const r = await rig();
    const hold = r.h.fake.hold("/playback/start");
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.controller.back();
    assert.deepEqual(r.exits, ["back"]);
    hold.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.urls, []);
    assert.deepEqual(ops(r.h), ["GET /playback/capabilities", "POST /playback/start", "DELETE /playback/S1"]);
    assert.match(String(only(bodies(r.h, "/playback/" + only(sessionIds(r.server)))).stop_id), UUID);
    await r.h.clock.advance(60000);
    assert.equal(ops(r.h).length, 3, "no progress for the abandoned attempt");
    assert.deepEqual(r.exits, ["back"]);
});

test("a superseding start plays only the newer attempt and stops the older one's session", async () => {
    const r = await rig();
    const hold = r.h.fake.hold("/playback/start");
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.controller.play({ ...MOVIE, fileId: "43", title: "Other", startSeconds: 0 });
    await r.h.clock.advance(0);
    hold.release();
    await r.h.clock.advance(0);

    const [first, second] = sessionIds(r.server);
    assert.ok(first !== undefined && second !== undefined);
    assert.equal(r.avplay.urls.length, 1);
    assert.ok(r.avplay.urls[0]?.includes(second));
    assert.ok(ops(r.h).indexOf("DELETE /playback/S1") !== -1);
    assert.equal(ops(r.h).indexOf("DELETE /playback/S2"), -1);
    const starts = bodies(r.h, "/start");
    assert.notEqual(starts[0]?.playback_attempt_id, starts[1]?.playback_attempt_id);
    assert.deepEqual(r.exits, []);
});

test("Back during prepare closes AVPlay; the late prepare callback cannot play or report", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "NONE");
    assert.deepEqual(r.exits, ["back"]);
    const stop = only(bodies(r.h, "/playback/" + only(sessionIds(r.server))));
    assert.equal(stop.installation_id, r.server.installationId);
    assert.equal(stop.position, 12.5, "the final sample is the source position the plan started at");

    r.avplay.finishPrepare();
    await r.h.clock.advance(60000);
    assert.equal(r.avplay.calls.indexOf("play"), -1);
    assert.equal(ops(r.h).filter((op) => op.endsWith("/progress")).length, 0);
});

test("a codec-route failure replans once per failed plan with echoed opaque keys; old-listener events are ignored", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const id = only(sessionIds(r.server));
    const firstListener = r.avplay.listener;
    const start = only(bodies(r.h, "/start"));
    const firstPlan = r.server.session(id);
    const failedPlanId = firstPlan.planId;
    const failedKey = firstPlan.planKey;

    r.avplay.finishPrepare("NotSupportedError");
    await r.h.clock.advance(0);
    const replan = only(bodies(r.h, "/replan"));
    assert.equal(replan.operation, "failure_recovery");
    assert.deepEqual(replan.failure, { classification: "avplay_prepare_failed" });
    assert.equal(replan.playback_attempt_id, start.playback_attempt_id);
    assert.equal(replan.failed_plan_id, failedPlanId);
    assert.equal(replan.plan_attempt_key, failedKey);
    assert.deepEqual(replan.attempted_plan_keys, [failedKey]);
    assert.equal(replan.attempt_count, 1);
    assert.equal(replan.position_seconds, 12.5);
    assert.deepEqual(replan.selected_tracks, { audio: { id: "file:42:audio:0", index: 0 } });
    assert.match(String(replan.replan_request_id), BOUNDED_IDENTIFIER);
    assert.match(String(replan.plan_attempt_id), BOUNDED_IDENTIFIER);
    assert.equal(r.avplay.urls.length, 2);
    assert.ok(r.avplay.urls[1]?.includes("st=signed-"));

    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");

    // Events the replaced transport's listener still receives while the new one plays.
    firstListener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    firstListener?.onstreamcompleted();
    firstListener?.oncurrentplaytime(99000);
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/replan").length, 1, "a late event from the replaced transport is ignored");
    assert.equal(r.avplay.state, "PLAYING");
    assert.deepEqual(r.exits, []);
    await r.h.clock.advance(10000);
    assert.equal(only(bodies(r.h, "/progress")).position, 12.5, "its time is not the new transport's");
});

test("a prepare that hangs is a failed route after 15 s, before the TV gives up on the app; its late success cannot touch the replacement", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    await r.h.clock.advance(14999);
    assert.equal(bodies(r.h, "/replan").length, 0);
    await r.h.clock.advance(1);
    assert.deepEqual(only(bodies(r.h, "/replan")).failure, { classification: "avplay_startup_timeout" });
    assert.equal(r.controller.diagnosticsDetails()?.avplayError, "startup_timeout");
    assert.equal(r.controller.diagnosticsDetails()?.routeFallbacks, 1);
    assert.equal(r.avplay.urls.length, 2);
    const opened = r.avplay.calls.length;

    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.slice(opened), [], "the first transport's prepare callback does nothing");
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.slice(opened), ["seekTo 12500"]);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
});

test("prepares that hang end in the playback error page within a bounded time, with AVPlay closed and nothing left running (#650)", async () => {
    // AVPlay never answers prepareAsync (an HLS transcode it cannot open): the app must show the error page rather than wait until the TV closes it.
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    for (let hang = 0; hang < 4; hang++) {
        await r.h.clock.advance(15000);
    }
    const replans = bodies(r.h, "/replan");
    assert.deepEqual(replans.map((body) => (body.failure as { classification?: string }).classification), ["avplay_startup_timeout", "avplay_startup_timeout", "avplay_startup_timeout"]);
    const view = last(r.views);
    assert.equal(view.phase, "error");
    assert.deepEqual(view.phase === "error" ? view.error : undefined, { kind: "playback_failed" });
    assert.equal(r.controller.diagnosticsDetails()?.avplayError, "startup_timeout");
    assert.equal(r.controller.diagnosticsDetails()?.routeFallbacks, 3);
    assert.equal(r.avplay.state, "NONE", "AVPlay is closed, not left in its half-open state");
    assert.equal(r.avplay.calls.filter((call) => call.startsWith("open ")).length, 4, "one open per route tried");
    assert.equal(r.avplay.calls.filter((call) => call === "close").length >= 4, true, "every hung route was closed");
    assert.equal(ops(r.h)[ops(r.h).length - 1], "DELETE /playback/S1", "the server session is stopped");
    assert.equal(r.h.clock.scheduled, 0, "no timer is left behind");
    // Nothing keeps reporting for a session that never played: the keep-alive posts made while it hung are the last.
    const progressWhileHung = bodies(r.h, "/progress").length;
    const before = playbackRequests(r.h).length;
    await r.h.clock.advance(120000);
    assert.equal(playbackRequests(r.h).length, before, "no progress or other request after the error");
    assert.equal(bodies(r.h, "/progress").length, progressWhileHung, "reporting stopped with the error page");
    assert.deepEqual(r.exits, [], "the app is not closed");
    r.controller.dismissError();
    assert.deepEqual(r.exits, ["error:playback_failed"]);
});

test("failure replans are bounded; then playback ends with an error and a stop", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    for (let failure = 0; failure < 4; failure++) {
        r.avplay.finishPrepare("UnknownError");
        await r.h.clock.advance(0);
    }
    const replans = bodies(r.h, "/replan");
    assert.deepEqual(replans.map((body) => body.attempt_count), [1, 2, 3]);
    assert.deepEqual(replans.map((body) => (Array.isArray(body.attempted_plan_keys) ? body.attempted_plan_keys.length : 0)), [1, 2, 3]);
    const view = last(r.views);
    assert.equal(view.phase, "error");
    assert.deepEqual(view.phase === "error" ? view.error : undefined, { kind: "playback_failed" });
    assert.equal(r.controller.diagnosticsDetails()?.avplayError, "prepareAsync:UnknownError");
    assert.equal(r.controller.diagnosticsDetails()?.routeFallbacks, 3);
    assert.equal(r.avplay.state, "NONE");
    assert.equal(ops(r.h)[ops(r.h).length - 1], "DELETE /playback/S1");
    assert.deepEqual(r.exits, []);
    r.controller.dismissError();
    assert.deepEqual(r.exits, ["error:playback_failed"]);
});

test("route recovery that runs out of attempts offers Retry for a fresh start at the same position", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    for (let failure = 0; failure < 4; failure++) {
        r.avplay.finishPrepare("UnknownError");
        await r.h.clock.advance(0);
    }
    const view = last(r.views);
    assert.equal(view.phase, "error");
    assert.deepEqual(view.phase === "error" ? view.error : undefined, { kind: "playback_failed" });
    assert.equal(view.phase === "error" && view.retryable, true);
    r.controller.retryCompletion();
    await r.h.clock.advance(0);
    const starts = bodies(r.h, "/start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1]?.file_id, MOVIE.fileId);
    assert.equal(starts[1]?.start_position, MOVIE.startSeconds);
    assert.notEqual(starts[0]?.playback_attempt_id, starts[1]?.playback_attempt_id);
    assert.equal(last(r.views).phase, "loading");
    r.controller.destroy();
});

test("a terminal replan decision ends playback with the server's reason", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.server.next.push({ terminal: "adaptation_exhausted" });
    r.avplay.finishPrepare("NotSupportedError");
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.equal(view.phase, "error");
    assert.deepEqual(view.phase === "error" ? view.error : undefined, {
        kind: "terminal",
        reason: "adaptation_exhausted",
        message: "Cannot play: adaptation_exhausted",
        retryable: false,
    });
});

test("a network failure before the first frame is not a failed route: no replan, the session is stopped", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare("InvalidAccessError");
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/replan").length, 0);
    const view = last(r.views);
    assert.deepEqual(view.phase === "error" ? view.error : undefined, { kind: "network" });
    assert.equal(ops(r.h)[ops(r.h).length - 1], "DELETE /playback/S1");
});

test("a retryable first start offers Retry and replays that request at the same position", async () => {
    const terminal = await rig();
    terminal.server.next.push({ terminal: "temporarily_unavailable", retryable: true });
    terminal.controller.play(MOVIE);
    await terminal.h.clock.advance(0);
    const terminalError = last(terminal.views);
    assert.equal(terminalError.phase, "error");
    assert.equal(terminalError.phase === "error" && terminalError.retryable, true);
    assert.deepEqual(terminalError.phase === "error" ? terminalError.error : undefined, {
        kind: "terminal",
        reason: "temporarily_unavailable",
        message: "Cannot play: temporarily_unavailable",
        retryable: true,
    });
    terminal.controller.retryCompletion();
    terminal.controller.retryCompletion();
    await terminal.h.clock.advance(0);
    const terminalStarts = bodies(terminal.h, "/start");
    assert.equal(terminalStarts.length, 2);
    assert.equal(terminalStarts[1]?.file_id, MOVIE.fileId);
    assert.equal(terminalStarts[1]?.start_position, MOVIE.startSeconds);
    assert.notEqual(terminalStarts[0]?.playback_attempt_id, terminalStarts[1]?.playback_attempt_id);
    assert.equal(last(terminal.views).phase, "loading");
    terminal.controller.destroy();

    const server = await rig();
    server.h.fake.script("/playback/start", problem(400, "validation_failed", "Rejected"));
    server.controller.play(MOVIE);
    await server.h.clock.advance(0);
    const serverError = last(server.views);
    assert.equal(serverError.phase === "error" && serverError.error.kind, "server");
    assert.equal(serverError.phase === "error" && serverError.retryable, true);
    server.controller.retryCompletion();
    await server.h.clock.advance(0);
    const serverStarts = bodies(server.h, "/start");
    assert.equal(serverStarts.length, 2);
    assert.equal(serverStarts[1]?.file_id, MOVIE.fileId);
    assert.equal(serverStarts[1]?.start_position, MOVIE.startSeconds);
    assert.equal(last(server.views).phase, "loading");
    server.controller.destroy();

    const network = await rig();
    network.server.next.push({ timeline: { source_start_seconds: 1200, player_start_seconds: 1200, timeline_offset_seconds: 0 } });
    network.controller.play({ ...MOVIE, startSeconds: undefined });
    await network.h.clock.advance(0);
    assert.equal("start_position" in (bodies(network.h, "/start")[0] ?? {}), false);
    network.avplay.finishPrepare("InvalidAccessError");
    await network.h.clock.advance(0);
    const networkError = last(network.views);
    assert.deepEqual(networkError.phase === "error" ? networkError.error : undefined, { kind: "network" });
    assert.equal(networkError.phase === "error" && networkError.retryable, true);
    network.controller.retryCompletion();
    await network.h.clock.advance(0);
    const networkStarts = bodies(network.h, "/start");
    assert.equal(networkStarts.length, 2);
    assert.equal(networkStarts[1]?.file_id, MOVIE.fileId);
    assert.equal(networkStarts[1]?.start_position, 1200);
    network.controller.destroy();

    const refused = await rig();
    refused.server.next.push({ terminal: "source_unreadable", retryable: false });
    refused.controller.play(MOVIE);
    await refused.h.clock.advance(0);
    const refusedError = last(refused.views);
    assert.equal(refusedError.phase === "error" && refusedError.retryable === true, false);
    refused.controller.retryCompletion();
    await refused.h.clock.advance(0);
    assert.equal(bodies(refused.h, "/start").length, 1);
    refused.controller.destroy();
});

test("Watch Companion reads the playing file only between the first frame and the end", async () => {
    const r = await rig();
    assert.equal(r.controller.companionPlayback(), undefined);
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    assert.equal(r.controller.companionPlayback(), undefined, "no read competes with the start");
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    const playback = r.controller.companionPlayback();
    assert.deepEqual({ contentId: playback?.contentId, fileId: playback?.fileId, isMovie: playback?.isMovie, isPaused: playback?.isPaused }, { contentId: MOVIE.contentId, fileId: "42", isMovie: true, isPaused: false });
    assert.equal(playback?.playbackAttemptId, bodies(r.h, "/start").at(-1)?.playback_attempt_id);
    r.controller.suspend();
    assert.equal(r.controller.companionPlayback(), undefined);
});

test("a Watch Companion position counts only once the server accepted it", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(30_000);
    const sent = bodies(r.h, "/progress").length;
    assert.equal(await r.controller.reportCompanionProgress(), 30);
    assert.equal(bodies(r.h, "/progress").length, sent + 1);
    assert.equal(bodies(r.h, "/progress").at(-1)?.position, 30);
    r.h.fake.script(`/playback/${id}/progress`, { status: 503 });
    assert.equal(await r.controller.reportCompanionProgress(), undefined);
    // A sample already on its way goes first, and the one the companion waits for follows it.
    const hold = r.h.fake.hold(`/playback/${id}/progress`);
    await r.h.clock.advance(10_000);
    const before = bodies(r.h, "/progress").length;
    r.avplay.tick(45_000);
    const accepted = r.controller.reportCompanionProgress();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/progress").length, before);
    hold.release();
    assert.equal(await accepted, 45);
    assert.equal(bodies(r.h, "/progress").length, before + 1);
});

test("closing Watch Companion undoes only the pause it made", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.pauseForCompanion();
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.resumeAfterCompanion();
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.setPaused(true);
    r.controller.pauseForCompanion();
    r.controller.resumeAfterCompanion();
    assert.equal(r.avplay.state, "PAUSED", "the viewer had paused");
    r.controller.setPaused(false);
    r.controller.pauseForCompanion();
    r.controller.setPaused(false);
    r.controller.setPaused(true);
    r.controller.resumeAfterCompanion();
    assert.equal(r.avplay.state, "PAUSED", "a later wish stays");
    r.controller.setPaused(false);
    r.controller.pauseForCompanion();
    r.controller.suspend();
    const calls = r.avplay.calls.length;
    r.controller.resumeAfterCompanion();
    assert.ok(!r.avplay.calls.slice(calls).includes("play"), "a film the app left does not start again");
});

for (const refused of [false, true]) test(`opening Watch Companion during a track change pauses once the change is ${refused ? "refused" : "made"}`, async () => {
    for (const closes of ["before", "after"] as const) {
        const r = await rig();
        const id = await playMovie(r);
        const held = r.h.fake.hold(`/playback/${id}/replan`);
        if (refused) r.server.next.push({ terminal: "adaptation_unavailable" });
        r.controller.selectAudio("file:42:audio:1");
        await r.h.clock.advance(0);
        r.controller.pauseForCompanion();
        if (closes === "before") r.controller.resumeAfterCompanion();
        held.release();
        await r.h.clock.advance(0);
        if (!refused) {
            r.avplay.finishPrepare();
            await r.h.clock.advance(0);
            if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) r.avplay.finishSeek();
            await r.h.clock.advance(0);
        }
        assert.equal(r.avplay.state, closes === "before" ? "PLAYING" : "PAUSED");
        if (closes === "after") r.controller.resumeAfterCompanion();
        assert.equal(r.avplay.state, "PLAYING", "closing undoes the pause it owed");
        r.controller.destroy();
    }
});

for (const who of ["the Sleep Timer", "a Pause press"] as const) test(`closing Watch Companion leaves the pause ${who} asked for during a track change`, async () => {
    const r = await rig();
    const id = await playMovie(r);
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push({ terminal: "adaptation_unavailable" });
    if (who === "the Sleep Timer") {
        // The timer runs out just after the change is asked for, well inside the request's own time limit.
        r.controller.setSleepTimer(5);
        await r.h.clock.advance(299_000);
        r.controller.selectAudio("file:42:audio:1");
        await r.h.clock.advance(1_000);
        r.controller.pauseForCompanion();
    } else {
        r.controller.selectAudio("file:42:audio:1");
        await r.h.clock.advance(0);
        r.controller.pauseForCompanion();
        r.controller.setPaused(true);
    }
    assert.equal(r.avplay.state, "PLAYING", "the change holds the pause back");
    held.release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.resumeAfterCompanion();
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.destroy();
});

test("progress is sequenced source time every 10 s; stop waits for the sample in flight and goes last", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(20000);
    await r.h.clock.advance(10000);
    r.avplay.tick(25000);
    r.controller.togglePause();
    assert.equal(r.avplay.state, "PAUSED");
    await r.h.clock.advance(10000);
    const hold = r.h.fake.hold(`/playback/${id}/progress`);
    await r.h.clock.advance(10000);

    r.controller.back();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["back"]);
    assert.equal(r.avplay.state, "NONE");
    assert.equal(ops(r.h).indexOf("DELETE /playback/S1"), -1, "stop waits for the progress in flight");
    assert.deepEqual(r.stops, []);
    hold.release();
    await r.h.clock.advance(0);

    const progress = bodies(r.h, "/progress");
    assert.deepEqual(
        progress.map((body) => [body.sequence, body.position, body.is_paused]),
        [
            [1, 20, false],
            [2, 25, true],
            [3, 25, true],
        ],
    );
    assert.ok(progress.every((body) => body.installation_id === r.server.installationId));
    const stop = only(bodies(r.h, `/playback/${id}`));
    assert.equal(stop.sequence, 4);
    assert.equal(stop.position, 25);
    assert.deepEqual(r.stops, [MOVIE.contentId]);
    assert.equal(ops(r.h)[ops(r.h).length - 1], "DELETE /playback/S1");
    await r.h.clock.advance(60000);
    assert.equal(bodies(r.h, "/progress").length, 3, "no progress after the stop");
});

test("an accepted Stop reports its title after Back has already exited", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${id}`);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["back"]);
    assert.deepEqual(r.stops, [], "the exit does not wait for Stop");
    hold.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.stops, [MOVIE.contentId]);
});

test("a Stop from an older playback attempt cannot report after its replacement exits", async () => {
    const r = await rig();
    const first = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${first}`);
    const second = await playMovie(r);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.deepEqual(r.stops, [MOVIE.contentId]);
    hold.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.stops, [MOVIE.contentId]);
    assert.notEqual(second, first);
});

test("a start cancelled before it owns a session cannot suppress the earlier movie save", async () => {
    const r = await rig();
    const first = await playMovie(r);
    const stop = r.h.fake.hold(`/playback/${first}`);
    const checking = r.h.fake.hold("/playback/capabilities");
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.heldReplies, 2);
    r.controller.back();
    stop.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.stops, [MOVIE.contentId]);
    checking.release();
    await r.h.clock.advance(0);
    assert.equal(r.server.sessions.size, 1);
});

test("a retired session cannot report another Stop after recovery replaces it", async () => {
    const r = await rig();
    const first = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${first}`);
    r.h.fake.script(`/playback/${first}/replan`, problem(409, "stale_playback_plan", "Plan replaced"));
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    await finishReplacement(r);
    assert.equal(r.server.sessions.size, 2);
    assert.equal(r.h.fake.heldReplies, 1);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.deepEqual(r.stops, [MOVIE.contentId]);
    hold.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.stops, [MOVIE.contentId]);
});

for (const kind of ["episode", "scheduled movie"]) test(`movie Details stay cached after Stop for ${kind} playback`, async () => {
    const r = await rig();
    const id = await playMovie(r, kind === "episode" ? EPISODE : { ...MOVIE, tvReceivedAt: r.h.clock.now() });
    r.controller.back();
    await r.h.clock.advance(0);
    assert.ok(r.server.session(id).receipt);
    assert.deepEqual(r.stops, []);
});

test("a different-title predecessor reports its accepted Stop after a successor starts", async () => {
    const r = await rig();
    const first = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${first}`);
    const second = await playMovie(r, { ...MOVIE, contentId: "movie-2", title: "Movie 2" });
    r.controller.back();
    await r.h.clock.advance(0);
    assert.deepEqual(r.stops, ["movie-2"]);
    hold.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.stops, ["movie-2", "movie-1"]);
    assert.notEqual(second, first);
});

test("a transient progress failure leaves the next sample and final STOP in sequence", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.h.fake.script(`/playback/${id}/progress`, { status: 503 });
    r.avplay.tick(20000);
    await r.h.clock.advance(10000);
    r.avplay.tick(30000);
    await r.h.clock.advance(10000);
    assert.deepEqual(bodies(r.h, "/progress").map(body => [body.sequence, body.position]), [[1, 20], [2, 30]]);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.back();
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, `/playback/${id}`)).sequence, 3);
    assert.notEqual(r.server.session(id).receipt, undefined);
});

test("a stop whose answer is lost is resent with the same stop_id and gets the stored receipt", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.h.fake.dropNextAnswer(`/playback/${id}`);
    r.controller.back();
    r.controller.destroy();
    await r.h.clock.advance(0);
    assert.deepEqual(r.stops, []);
    await r.h.clock.advance(1000);
    const stops = bodies(r.h, `/playback/${id}`);
    assert.equal(stops.length, 2);
    assert.deepEqual(stops[1], stops[0]);
    assert.equal(r.server.session(id).receipt?.stop_id, stops[0]?.stop_id);
    await r.h.clock.advance(60000);
    assert.equal(bodies(r.h, `/playback/${id}`).length, 2);
    assert.deepEqual(r.stops, [MOVIE.contentId], "only the replayed receipt confirms the position");
});

for (const outcome of ["Profile change", "timeouts", "lost replies", "HTTP refusal"] as const) {
    test(`Back exits immediately without reporting a saved position after ${outcome}`, async () => {
        const r = await rig();
        const path = `/playback/${await playMovie(r)}`;
        const held = outcome === "Profile change" ? r.h.fake.hold(path, true) : undefined;
        if (outcome === "HTTP refusal") r.h.fake.script(path, { status: 400 });
        for (let send = 0; send < 3; send++) {
            if (outcome === "timeouts") r.h.fake.hold(path);
            if (outcome === "lost replies") r.h.fake.dropNextAnswer(path);
        }
        r.controller.back();
        assert.deepEqual(r.exits, ["back"]);
        assert.equal(r.avplay.state, "NONE");
        r.controller.destroy();
        await r.h.clock.advance(0);
        if (held) {
            assert.equal(r.h.fake.heldReplies, 1);
            r.h.core.profiles.clear();
            held.release();
        }
        await r.h.clock.advance(60000);
        assert.equal(bodies(r.h, path).length, outcome === "timeouts" || outcome === "lost replies" ? 3 : 1);
        assert.deepEqual(r.stops, []);
        assert.deepEqual(r.exits, ["back"]);
    });
}

test("a replan whose answer is lost is resent unchanged; a new replan gets a new request id", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const id = only(sessionIds(r.server));
    r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
    r.avplay.finishPrepare("NotSupportedError");
    await r.h.clock.advance(0);
    await r.h.clock.advance(1000);
    const replans = bodies(r.h, "/replan");
    assert.equal(replans.length, 2);
    assert.deepEqual(replans[1], replans[0]);
    assert.equal(r.avplay.urls.length, 2);

    r.avplay.finishPrepare("NotSupportedError");
    await r.h.clock.advance(0);
    const next = bodies(r.h, "/replan")[2];
    assert.ok(next !== undefined);
    assert.notEqual(next.replan_request_id, replans[0]?.replan_request_id);
    assert.notEqual(next.plan_attempt_id, replans[0]?.plan_attempt_id, "each adopted plan gets its own plan_attempt_id");
    assert.equal(next.playback_attempt_id, replans[0]?.playback_attempt_id);
    assert.equal(next.attempt_count, 2);
});

for (const first of [0, 595, 599.999]) test(`a first clock reading of ${first}s cannot rewind a 600s resume point`, async () => {
    const r = await rig();
    await playMovie(r, { ...MOVIE, startSeconds: 600 });
    r.avplay.tick(first * 1000);
    await r.h.clock.advance(10_000);
    assert.equal(only(bodies(r.h, "/progress")).position, 600);
    r.avplay.tick(596_000);
    await r.h.clock.advance(10_000);
    assert.deepEqual(bodies(r.h, "/progress").map(body => body.position), [600, 596]);
});

test("a backward seek before the first clock reading keeps the viewer's earlier position", async () => {
    const r = await rig();
    await playMovie(r, { ...MOVIE, startSeconds: 600 });
    r.controller.seekBy(-10);
    r.avplay.finishSeek();
    r.avplay.tick(591_000);
    await r.h.clock.advance(10_000);
    assert.equal(only(bodies(r.h, "/progress")).position, 591);
});

test("a replacement stream checks its first clock reading in source time before stopping", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(600_000);
    r.server.next.push({
        delivery: "server_remux_hls",
        timeline: { source_start_seconds: 600, stream_origin_seconds: 594, player_start_seconds: 6, timeline_offset_seconds: 594 },
    });
    r.controller.selectSubtitle("file:42:subtitle:1");
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, "/replan")).position_seconds, 600);
    await finishReplacement(r);
    assert.equal(r.avplay.positionMs, 6000);
    r.avplay.tick(1000);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, "/playback/" + id)).position, 600);
});

test("a replacement session keeps its resume point on the first clock reading", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(600_000);
    r.server.sessions.delete(id);
    await r.h.clock.advance(10_000);
    assert.deepEqual(bodies(r.h, "/start").map(body => body.start_position), [12.5, 600]);
    await finishReplacement(r);
    r.avplay.tick(0);
    await r.h.clock.advance(10_000);
    assert.deepEqual(bodies(r.h, "/progress").map(body => body.position), [600, 600]);
});

test("an offset timeline reports source time and reanchors seeks through the server", async () => {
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
    const id = await playMovie(r, { ...MOVIE, startSeconds: 600 });
    assert.ok(r.avplay.calls.indexOf("seekTo 6000") !== -1, "the player starts at player_start, past the copied pre-roll");
    r.avplay.tick(16000);
    await r.h.clock.advance(10000);
    assert.equal(only(bodies(r.h, "/progress")).position, 610);

    const before = r.server.session(id);
    const planId = before.planId;
    const planKey = before.planKey;
    r.server.next.push({ timeline: { source_start_seconds: 600, player_start_seconds: 600, timeline_offset_seconds: 0, stream_origin_seconds: 0 } });
    r.controller.seekBy(-10);
    await r.h.clock.advance(0);
    const replan = only(bodies(r.h, "/replan"));
    assert.equal(replan.operation, "seek_reanchor");
    assert.equal(replan.position_seconds, 600);
    assert.equal(replan.failed_plan_id, planId);
    assert.equal(replan.plan_attempt_key, planKey);
    assert.deepEqual(replan.attempted_plan_keys, [], "a reanchor is not a failure");
    assert.equal("failure" in replan, false);
    assert.equal(r.avplay.urls.length, 2);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 600000");
});

for (const [name, start, skips, targets] of [
    ["five forward", 100, [10, 10, 10, 10, 10], [110, 150]],
    ["reverse to the first target", 100, [10, 10, -10], [110]],
    ["file start", 15, [-10, -10, -10], [5, 0]],
    ["file end", 7185, [10, 10, 10], [7195, 7200]],
] as const) test(`skips across a seek reload keep only the newest target: ${name}`, async t => {
    const r = await rig();
    t.after(() => r.controller.destroy());
    const plan = (at: number) => ({ delivery: "server_remux_hls", durationSeconds: 7200,
        timeline: { can_seek_anywhere: false, source_start_seconds: at, stream_origin_seconds: at, timeline_offset_seconds: at, player_start_seconds: 0 } });
    r.server.next.push(plan(start), ...targets.map(plan));
    const id = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.seekBy(skips[0]);
    await r.h.clock.advance(0);
    r.controller.seekBy(skips[1]);
    hold.release();
    await r.h.clock.advance(0);
    for (const delta of skips.slice(2)) r.controller.seekBy(delta);
    assert.equal(bodies(r.h, "/replan").length, 1);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.deepEqual(bodies(r.h, "/replan").map(body => body.position_seconds), targets);
    if (targets.length === 2) r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.equal(view.phase, "playing");
    assert.equal(view.positionSeconds, targets.at(-1));
    assert.equal(r.avplay.urls.length, 1 + targets.length);
});

test("a failed seek reload discards the next skip", async t => {
    const r = await rig();
    t.after(() => r.controller.destroy());
    r.server.next.push({ timeline: { can_seek_anywhere: false } }, { terminal: "source_unreadable" });
    await playMovie(r);
    r.controller.seekBy(10);
    r.controller.seekBy(10);
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "error");
    await playMovie(r);
    assert.equal(only(bodies(r.h, "/replan")).position_seconds, 22.5);
    assert.equal(r.avplay.state, "PLAYING");
});

for (const failure of ["PLAYER_ERROR_NOT_SUPPORTED_FORMAT", "PLAYER_ERROR_CONNECTION_FAILED", "lost reply"]) test(`a seek reload ending in ${failure} lands once on the newest skip`, async t => {
    const r = await rig();
    t.after(() => r.controller.destroy());
    const plan = (at: number) => ({ delivery: "server_remux_hls", durationSeconds: 7200,
        timeline: { can_seek_anywhere: false, source_start_seconds: at, stream_origin_seconds: at, timeline_offset_seconds: at, player_start_seconds: 0 } });
    r.server.next.push(plan(100), plan(110), plan(130));
    const id = await playMovie(r);
    const lost = failure === "lost reply";
    if (lost) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
    r.controller.seekBy(10);
    if (!lost) await r.h.clock.advance(0);
    r.controller.seekBy(10);
    r.controller.seekBy(10);
    if (!lost) r.avplay.finishPrepare(failure);
    await r.h.clock.advance(5000);
    assert.deepEqual(bodies(r.h, "/replan").map(body => [body.operation, body.position_seconds]),
        lost ? [["seek_reanchor", 110], ["seek_reanchor", 110]] : [["seek_reanchor", 110], ["failure_recovery", 130]]);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (lost) r.avplay.finishPrepare();
    await r.h.clock.advance(5000);
    const view = last(r.views);
    assert.equal(view.phase, "playing");
    assert.equal(view.positionSeconds, 130);
    assert.equal(bodies(r.h, "/replan").length, lost ? 3 : 2, "the newest skip runs once");
});

test("a missing session during a seek reload starts once at the newest skip", async t => {
    const r = await rig();
    t.after(() => r.controller.destroy());
    const plan = (at: number) => ({ delivery: "server_remux_hls", durationSeconds: 7200,
        timeline: { can_seek_anywhere: false, source_start_seconds: at, stream_origin_seconds: at, timeline_offset_seconds: at, player_start_seconds: 0 } });
    r.server.next.push(plan(100), plan(130));
    const id = await playMovie(r);
    r.h.fake.script(`/playback/${id}/replan`, problem(404, "not_found", "Not found"));
    r.controller.seekBy(10);
    r.controller.seekBy(10);
    r.controller.seekBy(10);
    await r.h.clock.advance(5000);
    r.avplay.finishPrepare();
    await r.h.clock.advance(5000);
    assert.equal(bodies(r.h, "/start").length, 2);
    assert.equal(bodies(r.h, "/start")[1]?.start_position, 130);
    assert.equal(bodies(r.h, "/replan").length, 1, "no second reload");
});

test("a skip queued behind a seek is dropped with a lost stream and does not run after a later seek", async t => {
    const r = await rig();
    t.after(() => r.controller.destroy());
    await playMovie(r);
    r.avplay.tick(60000);
    r.controller.seekBy(10);
    r.controller.seekBy(10);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(5000);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "playing");
    const seeks = () => r.avplay.calls.filter(call => call.startsWith("seekTo"));
    const before = seeks().length;
    r.controller.seekBy(-10);
    assert.equal(seeks().length, before + 1);
    for (let pending = 0; pending < 3; pending++) try { r.avplay.finishSeek(); await r.h.clock.advance(0); } catch { break; }
    assert.equal(seeks().length, before + 1, "the old skip stays dropped");
});

test("an old stream completing during a held seek reanchor cannot end the replacement", async () => {
    const r = await rig();
    r.server.next.push({ timeline: { can_seek_anywhere: false } });
    const id = await playMovie(r);
    r.avplay.tick(7190000);
    const oldListener = r.avplay.listener;
    assert.ok(oldListener !== undefined);
    const hold = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.seekBy(-10);
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, "/replan")).position_seconds, 7180);

    oldListener.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, [], "the superseded stream must not complete the playback attempt");
    assert.equal(r.server.session(id).receipt, undefined);
    assert.equal(r.avplay.state, "NONE", "close the superseded transport while waiting for the plan");
    assert.equal(last(r.views).phase, "loading");

    hold.release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, 2);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    oldListener.onstreamcompleted();
    assert.deepEqual(r.exits, []);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, []);
    assert.equal(completion(r).state, "ready", "movies retain the On Deck screen");
    assert.notEqual(r.server.session(id).receipt, undefined);
});

test("a seek on a direct plan stays local, at source time minus the offset", async () => {
    const r = await rig();
    await playMovie(r);
    r.avplay.tick(30000);
    r.controller.seekBy(-10);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 20000");
    r.controller.seekBy(-10);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 20000", "no second call while a seek is pending");
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 10000", "the second skip adds to the pending target (#724)");
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/replan").length, 0);
    await r.h.clock.advance(10000);
    assert.equal(only(bodies(r.h, "/progress")).position, 10);
});

// PlayerViewModel.queueSkipDebounce (silo-apple main 71a3beb9, PlayerViewModel.swift:7961-7985): each skip adds to the target still in
// flight (RelativeSeek.target(current:pending:delta:)), never to the position from before the skip (#724).
for (const [name, start, skips, landing] of [
    ["Fast Forward then Rewind", 30, [30, -10], 50],
    ["Rewind then Rewind", 60, [-10, -10], 40],
    ["Fast Forward then Fast Forward", 30, [30, 30], 90],
    ["three skips while the first is in flight", 30, [30, -10, -10], 40],
] as const) test(`${name} chained during a seek lands on the summed target, as on Apple TV`, async () => {
    const r = await rig();
    await playMovie(r);
    r.avplay.tick(start * 1000);
    const seeks = (): string[] => r.avplay.calls.filter(call => call.startsWith("seekTo "));
    const before = seeks().length;
    for (const skip of skips) r.controller.seekBy(skip);
    assert.deepEqual(seeks().slice(before), [`seekTo ${(start + (skips[0] ?? 0)) * 1000}`], "one seek at a time; the rest wait");
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.deepEqual(seeks().slice(before), [`seekTo ${(start + (skips[0] ?? 0)) * 1000}`, `seekTo ${landing * 1000}`], "no key is lost, and the queued seek adds every skip to the pending target");
    r.avplay.finishSeek();
    await r.h.clock.advance(10000);
    assert.equal(only(bodies(r.h, "/progress")).position, landing);
});

test("a skip queued behind a seek that fails measures from where playback really is", async () => {
    const r = await rig();
    await playMovie(r);
    r.avplay.tick(30000);
    r.controller.seekBy(30);
    r.controller.seekBy(-10);
    r.avplay.finishSeek("UnknownError");
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo ")).at(-1), "seekTo 20000", "Fast Forward failed at 0:30, so the Rewind goes to 0:20, not 0:50");
});

test("an absolute seek queued behind a seek that fails keeps its own target", async () => {
    const r = await rig();
    await playMovie(r);
    r.avplay.tick(30000);
    r.controller.seekBy(30);
    r.controller.seekToSeconds(100);
    r.avplay.finishSeek("UnknownError");
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo ")).at(-1), "seekTo 100000");
});

// Each queued skip is held at 0 and the duration as it is pressed, on both paths: a seek that lands and one that fails end in
// the same place (stand-in review of #725).
for (const [name, start, skips, outcome, landing] of [
    ["a chain that reaches 0 lands", 5, [-10, -10, 30], "lands", 30],
    ["a chain that reaches 0 behind a failed seek", 5, [-10, -10, 30], "fails", 30],
    ["a chain that reaches the end lands", 7180, [30, 30, -10], "lands", 7190],
    ["a chain that reaches the end behind a failed seek", 7180, [30, 30, -10], "fails", 7190],
    ["two skips behind a failed seek", 30, [30, -10, -10], "fails", 10],
] as const) test(`${name} where each press is held at 0 and the duration`, async () => {
    const r = await rig();
    await playMovie(r, { ...MOVIE, startSeconds: start });
    r.avplay.tick(start * 1000);
    for (const skip of skips) r.controller.seekBy(skip);
    r.avplay.finishSeek(outcome === "fails" ? "UnknownError" : undefined);
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo ")).at(-1), `seekTo ${landing * 1000}`);
});

test("a skip pressed after a queued absolute seek keeps that seek's target when the seek in flight fails", async () => {
    const r = await rig();
    await playMovie(r);
    r.avplay.tick(30000);
    r.controller.seekBy(30);
    r.controller.seekToSeconds(100);
    r.controller.seekBy(-10);
    r.avplay.finishSeek("UnknownError");
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo ")).at(-1), "seekTo 90000");
});

test("Rewind after a finished Fast Forward measures from the Fast Forward's landing, as on Apple TV", async () => {
    const r = await rig();
    await playMovie(r);
    r.avplay.tick(30000);
    r.controller.seekBy(30);
    r.avplay.finishSeek();
    await r.h.clock.advance(3000);
    r.controller.seekBy(-10);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo ")).at(-1), "seekTo 50000");
});

const neutralEnd = "This playback session ended. Start playing again.";
for (const path of ["progress", "replan"] as const) {
    for (const [reason, message] of [
        ["admin", "An administrator ended this playback session."],
        ["no_progress", "Playback stopped because it stalled for too long."],
        [undefined, neutralEnd],
        ["future_reason", neutralEnd],
        [42, neutralEnd],
        ["unreadable", neutralEnd],
    ] as const) test(`410 on ${path} explains the end until dismissed (${reason ?? "missing reason"})`, async () => {
        const r = await rig();
        const id = await playMovie(r);
        const refusal = problem(410, "playback_session_ended", "Private title");
        r.h.fake.script(`/playback/${id}/${path}`, reason === "unreadable" ? { status: 410, text: "Private body" } : {
            ...refusal, body: { ...refusal.body as object, reason, detail: "Private detail" },
        });
        r.avplay.tick(20000);
        if (path === "replan") r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await r.h.clock.advance(path === "replan" ? 1000 : 10000);
        assert.equal(r.avplay.state, "NONE");
        const view = last(r.views);
        assert.equal(view.phase, "error");
        assert.equal(view.retryable, false);
        assert.equal(view.error.kind, "terminal");
        assert.equal(view.error.message, message);
        const trace = r.controller.incidentTrace();
        assert.ok(trace);
        const incident = playbackIncident(trace, view.error);
        assert.ok(incident);
        assert.equal(incident.http, 410);
        assert.equal(incidentAutoEligible(incident), false);
        assert.doesNotMatch(JSON.stringify({ view, incident }), /Private|future_reason/);

        const requests = ["GET /playback/capabilities", "POST /playback/start", `POST /playback/S1/${path}`];
        assert.deepEqual(ops(r.h), requests);
        await r.h.clock.advance(60000);
        assert.deepEqual(last(r.views), view);
        assert.deepEqual(r.exits, []);
        assert.deepEqual(ops(r.h), requests);
        r.controller.back();
        await r.h.clock.advance(0);
        assert.deepEqual(r.exits, ["end:ended_by_server"]);
        assert.deepEqual(ops(r.h), requests);
        r.controller.destroy();
    });
}

test("a 410 on route recovery before the first picture never replaces the session", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.server.endByAdmin(only(sessionIds(r.server)));
    r.avplay.finishPrepare("NotSupportedError");
    await r.h.clock.advance(60000);
    assert.deepEqual(ops(r.h), ["GET /playback/capabilities", "POST /playback/start", "POST /playback/S1/replan"]);
    const view = last(r.views);
    assert.equal(view.phase, "error");
    assert.equal(view.retryable, false);
    assert.deepEqual(r.exits, []);
    r.controller.destroy();
});

test("a progress 410 after the first frame reports that playback was paused too long", async () => {
    const r = await rig();
    try {
        const id = await playMovie(r);
        r.avplay.tick(20000);
        const reason = "playback_session_paused_timeout";
        const serverText = "Private Server problem text";
        r.h.fake.script(`/playback/${id}/progress`, problem(410, reason, serverText));
        await r.h.clock.advance(10000);

        const view = last(r.views);
        assert.ok(view.phase === "error");
        assert.deepEqual(view.error, {
            kind: "terminal",
            reason,
            message: "Playback stopped because it was paused for too long. Start playing again.",
            retryable: false,
        });
        const trace = r.controller.incidentTrace();
        assert.ok(trace !== undefined);
        const incident = playbackIncident(trace, view.error);
        assert.ok(incident !== undefined);
        assert.equal(incident.shown, true);
        assert.deepEqual([incident.op, incident.stage, incident.code, incident.fs, incident.fc, incident.http],
            ["progress_report", "progress", reason, "progress", reason, 410]);
        assert.ok(!JSON.stringify(incident).includes(serverText));

        await r.h.clock.advance(60000);
        assert.equal(bodies(r.h, "/progress").length, 1);
        assert.equal(bodies(r.h, "/start").length, 1);
        assert.equal(bodies(r.h, "/replan").length, 0);
    } finally {
        r.controller.destroy();
    }
});

test("404 for a session that already played starts one replacement and is distinct from an administrator's end", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(20000);
    r.server.sessions.delete(id);
    await r.h.clock.advance(10000);
    await r.h.clock.advance(0);
    assert.equal(ops(r.h).filter((op) => op === "POST /playback/start").length, 2);
    assert.equal(ops(r.h).filter((op) => op.startsWith("DELETE")).length, 0);
    assert.equal(bodies(r.h, "/start")[1]?.start_position, 20);
    const replaced = last(r.views);
    assert.notEqual(replaced.phase === "error" ? replaced.error.kind : undefined, "session_expired");
});

test("a profile change tears playback down at once and acts no further for the old profile", async () => {
    const r = await rig();
    await playMovie(r);
    const count = ops(r.h).length;
    r.h.core.profiles.clear();
    assert.equal(r.avplay.state, "NONE");
    assert.deepEqual(r.exits, ["end:authority_changed"]);
    await r.h.clock.advance(60000);
    assert.equal(ops(r.h).length, count, "no progress or stop under another authority");

    const starting = await rig();
    const hold = starting.h.fake.hold("/playback/start");
    starting.controller.play(MOVIE);
    await starting.h.clock.advance(0);
    starting.h.core.profiles.clear();
    hold.release();
    await starting.h.clock.advance(60000);
    assert.deepEqual(starting.avplay.urls, []);
    assert.deepEqual(starting.exits, ["end:authority_changed"]);
});

test("only the natural-completion callback completes playback, after a final stop", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(7199000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    const stop = only(bodies(r.h, `/playback/${id}`));
    assert.equal(stop.position, 7199);
    assert.deepEqual(r.exits, []);
    assert.equal(completion(r).state, "ready", "movies retain the On Deck screen");
    assert.equal(r.avplay.state, "NONE");
});

test("EOF holds the handoff until pending progress and the exact final STOP receipt settle", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const progress = r.h.fake.hold(`/playback/${id}/progress`);
    r.avplay.tick(7000000);
    await r.h.clock.advance(10000);
    const stop = r.h.fake.hold(`/playback/${id}`);
    r.avplay.tick(7199000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, [], "EOF must not hand off while progress is unresolved");
    assert.equal(bodies(r.h, `/playback/${id}`).length, 0);
    progress.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, [], "EOF must not hand off while STOP is unresolved");
    const final = only(bodies(r.h, `/playback/${id}`));
    assert.equal(final.sequence, 2);
    assert.equal(final.position, 7199);
    assert.equal(final.is_paused, false);
    assert.equal(final.installation_id, r.server.installationId);
    assert.match(String(final.stop_id), UUID);
    stop.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, []);
    assert.equal(completion(r).state, "ready", "movies retain the On Deck screen");
    r.controller.destroy();
});

/** Catalog watch reads (`/watch/<id>`): the successor lookup and the fresh watch read after a confirmed STOP. */
const watchReads = (r: Rig): number => r.h.fake.requests.filter(q => q.path.startsWith("/watch/") && !q.path.includes("?")).length;

const EPISODE: PlayRequest = { contentId: "episode:s1e12", fileId: "42", title: "Harbor Lights chapter 1.2", startSeconds: 0, episode: true };

async function episodeRig(spoilers?: () => EpisodeSpoilerSettings, resolutionCap?: PlaybackDeps["resolutionCap"], stillWatchingThreshold?: () => number): Promise<Rig & { catalog: FakeCatalog }> {
    const r = await rig("p-owner", undefined, spoilers, resolutionCap, stillWatchingThreshold);
    const catalog = new FakeCatalog();
    catalog.fileIds.set(EPISODE.contentId, "42");
    catalog.fileIds.set("episode:s1e13", "43");
    r.h.fake.catalog = catalog;
    r.server.items.set(EPISODE.contentId, ["42"]);
    r.server.items.set("episode:s1e13", ["43"]);
    return { ...r, catalog };
}

test("Retry after Play next preserves the position reached before exhausted recovery", async () => {
    const r = await episodeRig();
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    r.controller.playNext();
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.tick(120000);
    r.server.next.push(...Array.from({ length: 3 }, () => ({ timeline: { source_start_seconds: 120, player_start_seconds: 120, timeline_offset_seconds: 0 } })));
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await r.h.clock.advance(0);
    for (let failure = 0; failure < 3; failure++) {
        r.avplay.finishPrepare("UnknownError");
        await r.h.clock.advance(0);
    }
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.error.kind === "playback_failed" && view.retryable);
    r.controller.retryCompletion();
    await r.h.clock.advance(0);
    const starts = bodies(r.h, "/start");
    assert.equal(starts.length, 3);
    assert.equal(starts[2]?.file_id, "43");
    assert.equal(starts[2]?.start_position, 120);
    r.controller.destroy();
});

function completion(r: Rig): Extract<PlaybackView, { phase: "completion" }> {
    const view = last(r.views);
    assert.equal(view.phase, "completion");
    assert.ok(view.phase === "completion");
    return view;
}

async function autoplayRig(enabled: boolean, promptSeconds?: number, spoilers?: () => EpisodeSpoilerSettings, autoNextScopes: readonly string[] = ["profile", "profile_device"], stillWatchingThreshold?: () => number): Promise<Rig & { catalog: FakeCatalog; settings: FakeSettings }> {
    const r = await episodeRig(spoilers, undefined, stillWatchingThreshold);
    const settings = new FakeSettings(r.h.fake);
    settings.overrides.set("playback.auto_play_next", enabled);
    const contract = fixture("settings_contract_ok");
    contract.revision = settings.revision;
    assert.ok(Array.isArray(contract.definitions));
    if (promptSeconds !== undefined) {
        contract.definitions.push({ key: "playback.next_up_prompt_seconds", introduced_in: 1, persistence: "remote", allowed_scopes: ["profile", "profile_device"], resolution_order: ["profile_device", "profile", "default"], value_schema: { type: "integer", minimum: 0, maximum: 120 }, default_value: 30 });
        settings.overrides.set("playback.next_up_prompt_seconds", promptSeconds);
    }
    contract.definitions.push({ key: "playback.auto_play_next", introduced_in: 1, persistence: "remote", allowed_scopes: autoNextScopes, resolution_order: [...autoNextScopes].reverse().concat("default"), value_schema: { type: "boolean" }, default_value: true });
    r.h.fake.script("/settings/contract", { status: 200, body: contract });
    return { ...r, settings };
}

const SERIES_AUDIO = "/audio-prefs/series%3As1";
const SERIES_SUBTITLES = "/subtitle-prefs/series%3As1";

function episodeWrites(r: Rig): RecordedRequest[] {
    return r.h.fake.requests.filter(request => /^\/(audio|subtitle)-prefs\//.test(request.path));
}

function playingTracks(r: Rig) {
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    return [view.tracks.selectedAudioId, view.tracks.selectedSubtitleId];
}

async function episodeTracks(missing = false, showForced = false) {
    const r = await autoplayRig(true);
    const first = r.server.file("42");
    const audio = missing ? first.audio.slice(0, 1) : [first.audio[0]!, first.audio[2]!, first.audio[1]!];
    const inventory = (missing ? [] : [0, 3, 1, 2]).map((old, index) => ({
        ...first.inventory[old], track_id: `file:43:subtitle:${index}`, combined_index: index, stream_index: index + 5,
    }));
    r.server.files.set("43", { id: "43", audio, inventory });
    const next = { versions: [{ file_id: "43", duration_seconds: 5400, audio_tracks: audio }], effective_show_forced_subtitles: showForced };
    r.catalog.watchOverrides.set("episode:s1e13", next);
    r.h.fake.extraRoutes.unshift((method, path, headers, body) => {
        if (method !== "PUT" || headers["x-profile-id"] !== "p-owner") return undefined;
        if (path === SERIES_AUDIO) {
            const pick = audio.findIndex(track => track.language === body?.audio_language);
            r.server.automaticAudioIndex = pick < 0 ? 0 : pick;
        } else if (path === SERIES_SUBTITLES) {
            r.catalog.watchOverrides.set("episode:s1e13", {
                ...next, effective_subtitle_mode: body?.subtitle_mode, effective_subtitle_language: body?.subtitle_language,
                effective_subtitle_track_signature: body?.track_signature,
            });
        } else return undefined;
        return { status: 204 };
    });
    return r;
}

function startWithSavedSubtitle(r: Rig & { catalog: FakeCatalog }, subtitle: number): void {
    r.catalog.watchOverrides.set(EPISODE.contentId, { effective_subtitle_track_signature: r.server.file("42").inventory[subtitle] });
    r.server.next.push({ subtitle });
}

async function changeEpisodeTrack(r: Rig, kind: "audio" | "subtitle", ordinal?: number): Promise<void> {
    if (kind === "audio") r.controller.selectAudio(`file:42:audio:${ordinal}`);
    else r.controller.selectSubtitle(ordinal === undefined ? undefined : `file:42:subtitle:${ordinal}`);
    await r.h.clock.advance(0);
    await finishReplacement(r);
}

async function autoplayEpisode(r: Rig): Promise<void> {
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(9000);
    assert.equal(completion(r).countdown, 1);
    assert.equal(bodies(r.h, "/start").length, 1);
    await r.h.clock.advance(1000);
    assert.deepEqual(bodies(r.h, "/start").map(body => [body.file_id, body.audio_track_id, body.subtitle_track_id]),
        [["42", undefined, undefined], ["43", undefined, undefined]]);
    await finishReplacement(r);
}

test("episode tracks follow the viewer through automatic Up Next with reordered files (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    await playMovie(r, EPISODE);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/watch/episode%3As1e13").length, 1, "Up Next already read the next file");
    await changeEpisodeTrack(r, "audio", 1);
    await changeEpisodeTrack(r, "subtitle", 3);
    assert.deepEqual(playingTracks(r), ["file:42:audio:1", "file:42:subtitle:3"]);
    assert.deepEqual(bodies(r.h, "/replan").map(body => body.operation), ["track_change", "track_change"]);
    await autoplayEpisode(r);
    assert.deepEqual(playingTracks(r), ["file:43:audio:2", "file:43:subtitle:1"]);
    assert.deepEqual(episodeWrites(r).map(req => [req.method, req.path, req.headers["x-profile-id"], req.body]), [
        ["PUT", SERIES_AUDIO, "p-owner", { audio_track_index: 1, audio_language: "ja",
            track_signature: { language: "ja", title: "Japanese", codec: "aac", layout: "stereo", channels: 2, default: false } }],
        ["PUT", SERIES_SUBTITLES, "p-owner", { subtitle_track_index: 2, subtitle_language: "fre", external_subtitle_path: "", subtitle_mode: "always",
            track_signature: { source: "embedded", language: "fre", codec: "dvd_subtitle", label: "French", forced: false, hearing_impaired: false } }],
    ]);
    assert.equal(bodies(r.h, "/replan").length, 3, "one automatic subtitle replan, no write back");
    assert.deepEqual(bodies(r.h, "/replan")[2]?.selected_tracks, { audio: { id: "file:43:audio:2", index: 2 }, subtitle: { id: "file:43:subtitle:1" } });
});

test("episode tracks fall back to the next file's defaults when both picks are missing (#1333)", async t => {
    const r = await episodeTracks(true);
    t.after(() => r.controller.destroy());
    await playMovie(r, EPISODE);
    await changeEpisodeTrack(r, "audio", 1);
    await changeEpisodeTrack(r, "subtitle", 3);
    await autoplayEpisode(r);
    assert.deepEqual(playingTracks(r), ["file:43:audio:0", undefined]);
    assert.deepEqual(episodeWrites(r).map(req => req.path), [SERIES_AUDIO, SERIES_SUBTITLES]);
    assert.equal(bodies(r.h, "/replan").length, 2);
});

test("an audio pick leaves primary subtitles alone and a subtitle pick leaves audio alone (#1333)", async t => {
    for (const audio of [true, false]) {
        const r = await episodeTracks();
        t.after(() => r.controller.destroy());
        if (audio) startWithSavedSubtitle(r, 3);
        else r.server.automaticAudioIndex = 1;
        await playMovie(r, EPISODE);
        if (audio) await changeEpisodeTrack(r, "audio", 1);
        else await changeEpisodeTrack(r, "subtitle", 3);
        assert.deepEqual(playingTracks(r), ["file:42:audio:1", "file:42:subtitle:3"]);
        assert.deepEqual(episodeWrites(r).map(req => req.path), [audio ? SERIES_AUDIO : SERIES_SUBTITLES]);
    }
});

test("explicit episode Off keeps the Profile's forced subtitle rule through Up Next (#1333)", async t => {
    for (const forced of [false, true]) {
        const r = await episodeTracks(false, forced);
        t.after(() => r.controller.destroy());
        startWithSavedSubtitle(r, 3);
        await playMovie(r, EPISODE);
        await changeEpisodeTrack(r, "subtitle");
        await autoplayEpisode(r);
        assert.deepEqual(playingTracks(r), ["file:43:audio:0", forced ? "file:43:subtitle:2" : undefined]);
        assert.deepEqual(only(episodeWrites(r)).body, { subtitle_track_index: -1, subtitle_language: "", external_subtitle_path: "", subtitle_mode: "off" });
    }
});

test("a preloaded episode waits for ordered saves and cancels the start on Back or Profile change (#1333)", async t => {
    for (const action of ["advance", "back", "profile"] as const) {
        const r = await episodeTracks();
        t.after(() => r.controller.destroy());
        await playMovie(r, EPISODE);
        const held = r.h.fake.hold(SERIES_AUDIO);
        await changeEpisodeTrack(r, "audio", 2);
        await changeEpisodeTrack(r, "audio", 1);
        assert.deepEqual(episodeWrites(r).map(req => req.body?.audio_track_index), [2]);
        const view = last(r.views);
        assert.ok(view.phase === "playing" && view.durationSeconds);
        r.avplay.tick((view.durationSeconds - 0.3) * 1000);
        await r.h.clock.advance(0);
        assert.equal(bodies(r.h, "/start").length, 1, "no start before the latest pick lands");
        if (action === "profile") r.h.core.profiles.clear();
        if (action === "back") r.controller.back();
        await r.h.clock.advance(0);
        assert.equal(r.h.fake.heldReplies, action === "profile" ? 0 : 1);
        held.release();
        await r.h.clock.advance(0);
        assert.deepEqual(episodeWrites(r).map(req => req.body?.audio_track_index), action === "profile" ? [2] : [2, 1]);
        assert.equal(bodies(r.h, "/start").length, action === "advance" ? 2 : 1);
        if (action === "advance") {
            await finishReplacement(r);
            assert.deepEqual(playingTracks(r), ["file:43:audio:2", undefined]);
        }
    }
});

test("refused, superseded and automatic episode track changes never save a choice (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    r.catalog.watchOverrides.set(EPISODE.contentId, { effective_subtitle_mode: "always", effective_subtitle_language: "fre" });
    const id = await playMovie(r, EPISODE);
    assert.deepEqual(playingTracks(r), ["file:42:audio:0", "file:42:subtitle:3"]);
    r.server.next.push({ terminal: "audio_unavailable" }, { terminal: "subtitle_unavailable" });
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    r.controller.selectSubtitle("file:42:subtitle:2");
    await r.h.clock.advance(0);
    const held = r.h.fake.hold(`/playback/${id}/replan`, true);
    r.controller.selectSubtitle("file:42:subtitle:2");
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/replan").length, 4);
    await playMovie(r, MOVIE);
    held.release();
    await r.h.clock.advance(0);
    assert.deepEqual(episodeWrites(r), []);
    assert.deepEqual(playingTracks(r), ["file:42:audio:0", undefined]);
});

test("only the latest episode subtitle queued during a Direct Play switch is remembered (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    const id = await playMovie(r, EPISODE);
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectSubtitle("file:42:subtitle:1");
    await r.h.clock.advance(0);
    r.controller.selectSubtitle("file:42:subtitle:3");
    held.release();
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.ok(r.avplay.calls.at(-1)?.startsWith("seekTo"), r.avplay.calls.join(", "));
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    await finishReplacement(r);
    assert.equal(bodies(r.h, "/replan").length, 2);
    assert.deepEqual(playingTracks(r), ["file:42:audio:0", "file:42:subtitle:3"]);
    assert.deepEqual(episodeWrites(r).map(req => req.body?.subtitle_language), ["fre"]);
});

for (const route of ["automatic advance", "manual advance", "seek", "reopen"]) {
    test(`Off queued behind a refused embedded subtitle survives ${route} (#1333)`, async t => {
        const r = await episodeTracks();
        t.after(() => r.controller.destroy());
        const file = r.server.file("42");
        r.server.files.set("42", { ...file, inventory: file.inventory.slice(0, 3) });
        const french = { effective_subtitle_mode: "always", effective_subtitle_language: "fre", effective_show_forced_subtitles: false };
        r.catalog.watchOverrides.set(EPISODE.contentId, french);
        r.catalog.watchOverrides.set("episode:s1e13", { ...r.catalog.watchOverrides.get("episode:s1e13"), ...french });
        const id = await playMovie(r, EPISODE);
        assert.deepEqual(playingTracks(r), ["file:42:audio:0", undefined]);
        const held = r.h.fake.hold(`/playback/${id}/replan`);
        r.server.next.push({ terminal: "subtitle_unavailable" });
        r.controller.selectSubtitle("file:42:subtitle:1");
        await r.h.clock.advance(0);
        assert.equal(r.h.fake.heldReplies, 1);
        r.controller.selectSubtitle(undefined);
        if (route === "seek") r.controller.seekBy(15);
        if (route === "reopen") r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await r.h.clock.advance(0);
        assert.deepEqual(episodeWrites(r), []);
        held.release();
        await r.h.clock.advance(0);
        if (route === "seek" || route === "reopen") {
            assert.deepEqual(episodeWrites(r), []);
            if (route === "seek") r.avplay.finishSeek();
            else await finishReplacement(r);
            await r.h.clock.advance(0);
        }
        assert.deepEqual(playingTracks(r), ["file:42:audio:0", undefined]);
        assert.deepEqual(bodies(r.h, "/replan").map(body => body.operation),
            route === "reopen" ? ["track_change", "failure_recovery"] : ["track_change"]);
        if (route === "manual advance") {
            r.avplay.listener?.onstreamcompleted();
            await r.h.clock.advance(0);
            assert.equal(completion(r).countdown, 10);
            r.controller.playNext();
            await r.h.clock.advance(0);
            await finishReplacement(r);
        } else await autoplayEpisode(r);
        assert.deepEqual(bodies(r.h, "/start").map(body => body.file_id), ["42", "43"]);
        assert.deepEqual(playingTracks(r), ["file:43:audio:0", undefined]);
        assert.deepEqual(episodeWrites(r).map(req => [req.method, req.path, req.headers["x-profile-id"], req.body]), [
            ["PUT", SERIES_SUBTITLES, "p-owner", { subtitle_track_index: -1, subtitle_language: "", external_subtitle_path: "", subtitle_mode: "off" }],
        ]);
    });
}

test("automatic advance waits for the primary subtitle save (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    await playMovie(r, EPISODE);
    const held = r.h.fake.hold(SERIES_SUBTITLES);
    await changeEpisodeTrack(r, "subtitle", 3);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(10000);
    assert.equal(r.h.fake.heldReplies, 1);
    assert.equal(bodies(r.h, "/start").length, 1);
    held.release();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    await finishReplacement(r);
    assert.deepEqual(playingTracks(r), ["file:43:audio:0", "file:43:subtitle:1"]);
    assert.deepEqual(episodeWrites(r).map(req => [req.method, req.path]), [["PUT", SERIES_SUBTITLES]]);
});

test("automatic advance starts after the bounded episode preference wait (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    await playMovie(r, EPISODE);
    const held = r.h.fake.hold(SERIES_AUDIO);
    await changeEpisodeTrack(r, "audio", 1);
    assert.equal(r.h.fake.heldReplies, 1);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(10000);
    assert.equal(bodies(r.h, "/start").length, 1);
    await r.h.clock.advance(15000);
    assert.equal(bodies(r.h, "/start").length, 2);
    held.release();
});

const ENGLISH_SIGNS = { subtitle_track_index: 0, subtitle_language: "eng", external_subtitle_path: "", subtitle_mode: "always",
    track_signature: { source: "embedded", language: "eng", codec: "ass", label: "English (Signs)", forced: true, hearing_impaired: false } };

test("an HLS rendition report saves just the confirmed primary subtitle on the open stream (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    const rendition = { groupId: "sub", name: "English Signs", index: 1 };
    const stream = { delivery: "server_transcode_hls", protocol: "hls", container: "mpegts",
        url: (id: string) => `/api/v2/stream/${id}?st=renditions`, hlsRenditions: [{ ...rendition, trackId: "file:42:subtitle:1" }] };
    r.server.next.push(stream, { ...stream, subtitle: 1, decisionRendition: { ...rendition, format: "vtt" } });
    r.avplay.tracks = [{ index: 7, type: "TEXT", extra_info: '{"track_lang":"eng"}' }];
    const id = await playMovie(r, EPISODE);
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectSubtitle("file:42:subtitle:1");
    await r.h.clock.advance(0);
    assert.equal(r.avplay.textIndex, 7);
    assert.equal(r.h.fake.heldReplies, 1);
    assert.deepEqual(only(bodies(r.h, "/replan")).selected_tracks, { audio: { id: "file:42:audio:0", index: 0 }, subtitle: { id: "file:42:subtitle:1" } });
    assert.deepEqual(episodeWrites(r), []);
    held.release();
    await r.h.clock.advance(0);
    assert.equal(opens(r).length, 1);
    assert.deepEqual(playingTracks(r), ["file:42:audio:0", "file:42:subtitle:1"]);
    assert.deepEqual(episodeWrites(r).map(req => [req.method, req.path, req.headers["x-profile-id"], req.body]), [
        ["PUT", SERIES_SUBTITLES, "p-owner", ENGLISH_SIGNS],
    ]);
});

for (const pick of ["audio", "subtitle"] as const) {
    test(`native subtitle fallback saves the confirmed ${pick} only when the same track plays (#1333)`, async t => {
        const fallback = {
            changed: { audio: 0, clearSubtitle: true },
            foreign: { effectiveFileId: "43" },
            refused: { terminal: "subtitle_unavailable" },
            same: { delivery: "server_transcode_hls" },
        };
        for (const [outcome, decision] of Object.entries(fallback)) {
            const r = await episodeTracks();
            t.after(() => r.controller.destroy());
            if (pick === "audio") startWithSavedSubtitle(r, 1);
            await playMovie(r, EPISODE);
            r.server.next.push({ audio: pick === "audio" ? 1 : 0, subtitle: 1, hlsRenditions: [], timeline: { player_start_seconds: 0 } }, decision);
            if (pick === "audio") r.controller.selectAudio("file:42:audio:1");
            else r.controller.selectSubtitle("file:42:subtitle:1");
            await r.h.clock.advance(0);
            r.avplay.finishPrepare();
            await r.h.clock.advance(0);
            if (r.avplay.calls.at(-1)?.startsWith("seekTo")) {
                r.avplay.finishSeek();
                await r.h.clock.advance(0);
            }
            assert.deepEqual(bodies(r.h, "/replan").map(body => body.operation), ["track_change", "track_change"]);
            assert.deepEqual(episodeWrites(r), []);
            if (outcome === "refused") {
                assert.equal(last(r.views).phase, "error");
                continue;
            }
            await finishReplacement(r);
            if (outcome !== "same") {
                assert.deepEqual(episodeWrites(r), [], outcome);
                continue;
            }
            assert.deepEqual(playingTracks(r), [pick === "audio" ? "file:42:audio:1" : "file:42:audio:0", "file:42:subtitle:1"]);
            const write = only(episodeWrites(r));
            assert.equal(write.path, pick === "audio" ? SERIES_AUDIO : SERIES_SUBTITLES);
            if (pick === "audio") assert.equal(write.body?.audio_track_index, 1);
            else assert.deepEqual(write.body, ENGLISH_SIGNS);
        }
    });
}

test("a repeated embedded subtitle pick saves once after the replacement opens (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    const id = await playMovie(r, EPISODE);
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectSubtitle("file:42:subtitle:1");
    await r.h.clock.advance(0);
    r.controller.selectSubtitle("file:42:subtitle:1");
    held.release();
    await r.h.clock.advance(0);
    assert.deepEqual(episodeWrites(r), []);
    await finishReplacement(r);
    assert.deepEqual(playingTracks(r), ["file:42:audio:0", "file:42:subtitle:1"]);
    assert.equal(bodies(r.h, "/replan").length, 1);
    assert.deepEqual(episodeWrites(r).map(req => req.body), [ENGLISH_SIGNS]);
});

for (const target of ["Details", "On Deck", "episode hints", "explicit tracks", "another series"]) {
    test(`a start from ${target} waits only for saves to its own series (#1333)`, async t => {
        const r = await episodeTracks();
        t.after(() => r.controller.destroy());
        const other = target === "another series";
        const contentId = other ? "episode:s2e13" : "episode:s1e13";
        r.catalog.fileIds.set(contentId, "43");
        r.server.items.set(contentId, ["43"]);
        const detail = decodeItemDetail(r.catalog.route("GET", `/catalog/items/${encodeURIComponent(contentId)}`, "p-owner")?.body);
        const choices = playChoices(detail);
        assert.ok(choices);
        let request = choices.fromStart;
        if (target === "On Deck") {
            r.catalog.households.get("p-owner")!.sections = [{ id: "continue_watching", title: "Continue Watching", items: [contentId] }];
            const deck = await onDeckPlay(async spec => spec.decode(r.catalog.route("GET", spec.path, "p-owner")?.body), "movie:m0001");
            assert.ok(deck);
            request = deck;
        } else if (target === "episode hints") {
            request = { contentId, fileId: "43", episode: true, title: detail.title, startSeconds: 0,
                subtitlePreferences: { mode: "auto", language: undefined, showForced: false, signature: undefined, audioLanguage: "en",
                    episode: { seriesId: "series:s1", fileId: "43", external: [] } } };
        } else if (target === "explicit tracks") {
            r.catalog.watchOverrides.set(contentId, { ...r.catalog.watchOverrides.get(contentId), effective_subtitle_mode: "always", effective_subtitle_language: "fre" });
            request = { ...request, audioTrackId: "file:43:audio:1", subtitle: { kind: "off" } };
        }
        await playMovie(r, EPISODE);
        const held = r.h.fake.hold(SERIES_AUDIO);
        await changeEpisodeTrack(r, "audio", 2);
        await changeEpisodeTrack(r, "audio", 1);
        r.controller.back();
        const before = r.h.fake.requests.length;
        r.controller.play(request);
        await r.h.clock.advance(0);
        assert.deepEqual(episodeWrites(r).map(req => req.body?.audio_track_index), [2]);
        const starts = bodies(r.h, "/start").length;
        held.release();
        await r.h.clock.advance(0);
        const reads = r.h.fake.requests.slice(before).filter(req => /^\/(watch|catalog)\//.test(req.path));
        const id = encodeURIComponent(contentId);
        assert.deepEqual(reads.map(req => req.path), [`/watch/${id}?file_id=43`, `/catalog/items/${id}/versions`]);
        await finishReplacement(r);
        assert.deepEqual(episodeWrites(r).map(req => req.body?.audio_track_index), [2, 1]);
        const explicit = target === "explicit tracks";
        assert.deepEqual(bodies(r.h, "/start").map(body => body.audio_track_id), [undefined, explicit ? "file:43:audio:1" : undefined]);
        assert.deepEqual(playingTracks(r), [other ? "file:43:audio:0" : explicit ? "file:43:audio:1" : "file:43:audio:2", undefined]);
        assert.equal(starts, other ? 2 : 1);
    });
}

test("secondary, session-only and scheduled episode tracks stay out of library preferences (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    const file = r.server.file("42");
    r.server.files.set("42", { ...file, inventory: file.inventory.map((track, index) => index === 4 ? { ...track, url: `${String(track.url)}&token=synthetic` } : track) });
    r.catalog.watchOverrides.set(EPISODE.contentId, { effective_subtitle_track_signature: file.inventory[0] });
    r.server.next.push({ subtitle: 0, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:01.000 --> 00:04.000\nPrimary" });
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:01.000 --> 00:04.000\nSecondary" });
    await playMovie(r, EPISODE);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.secondary?.selectedId, "file:42:subtitle:4");
    r.server.next.push({ subtitle: 4 });
    await changeEpisodeTrack(r, "subtitle", 4);
    assert.deepEqual(playingTracks(r), ["file:42:audio:0", "file:42:subtitle:4"]);
    r.catalog.watchOverrides.delete(EPISODE.contentId);
    await playMovie(r, { ...EPISODE, tvReceivedAt: r.h.clock.now() });
    await changeEpisodeTrack(r, "audio", 1);
    await changeEpisodeTrack(r, "subtitle", 3);
    assert.deepEqual(playingTracks(r), ["file:42:audio:1", "file:42:subtitle:3"]);
    assert.deepEqual(episodeWrites(r), []);
});

test("a failed episode preference save neither retries nor blocks automatic advance (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    r.h.fake.script(SERIES_AUDIO, problem(503, "unavailable", "Unavailable"));
    await playMovie(r, EPISODE);
    await changeEpisodeTrack(r, "audio", 1);
    await autoplayEpisode(r);
    assert.deepEqual(episodeWrites(r).map(req => req.path), [SERIES_AUDIO]);
    assert.deepEqual(playingTracks(r), ["file:43:audio:0", undefined]);
});

test("explicit Off on an already silent episode saves Off without changing the stream (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    await playMovie(r, EPISODE);
    r.controller.selectSubtitle(undefined);
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/replan").length, 0);
    assert.equal(only(episodeWrites(r)).body?.subtitle_mode, "off");
});

test("confirming the current episode tracks remembers them without reopening the file (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    startWithSavedSubtitle(r, 3);
    await playMovie(r, EPISODE);
    assert.deepEqual(playingTracks(r), ["file:42:audio:0", "file:42:subtitle:3"]);
    assert.deepEqual(episodeWrites(r), []);
    r.controller.selectAudio("file:42:audio:0");
    r.controller.selectSubtitle("file:42:subtitle:3");
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/replan").length, 0);
    assert.equal(opens(r).length, 1);
    assert.deepEqual(episodeWrites(r).map(req => [req.path, req.body?.audio_track_index ?? req.body?.subtitle_track_index]),
        [[SERIES_AUDIO, 0], [SERIES_SUBTITLES, 2]]);
});

test("Back to Details waits for the player's series save without holding another series (#1333)", async t => {
    const r = await episodeTracks();
    t.after(() => r.controller.destroy());
    const refreshed: string[] = [];
    const details = (key: string) => new PreplayAudioPreference(r.h.core.session, key, () => undefined, async () => { refreshed.push(key); });
    const same = details("series:s1"), other = details("series:s2");
    const second = "/audio-prefs/series%3As2";
    r.h.fake.extraRoutes.unshift((method, path) => {
        if (path !== SERIES_AUDIO && path !== second) return;
        if (method === "DELETE") return { status: 204 };
        if (method === "GET") return problem(404, "not_found", "No preference");
        return;
    });
    await playMovie(r, EPISODE);
    const held = r.h.fake.hold(SERIES_AUDIO);
    await changeEpisodeTrack(r, "audio", 1);
    r.controller.back();
    same.start();
    same.choose(undefined);
    other.start();
    other.choose(undefined);
    await r.h.clock.advance(0);
    assert.deepEqual(refreshed, ["series:s2"]);
    assert.deepEqual(episodeWrites(r).map(req => [req.path, req.method]),
        [[SERIES_AUDIO, "PUT"], [second, "DELETE"], [second, "GET"]]);
    held.release();
    await r.h.clock.advance(0);
    assert.deepEqual(episodeWrites(r).slice(3).map(req => [req.path, req.method]), [[SERIES_AUDIO, "DELETE"], [SERIES_AUDIO, "GET"]]);
    assert.equal(same.failed, false);
    assert.equal(same.pending, false);
    assert.deepEqual(refreshed, ["series:s2", "series:s1", "series:s1"]);
    same.stop();
    other.stop();
});

test("an external episode subtitle needs a catalog selection index to persist (#1333)", async t => {
    for (const index of [undefined, 17]) {
        const r = await episodeTracks();
        t.after(() => r.controller.destroy());
        r.catalog.watchOverrides.set(EPISODE.contentId, { versions: [{ file_id: "42", duration_seconds: 5400, subtitle_tracks: [
            { external: true, index, language: "eng", title: "English", codec: "srt", file_name: "Harbor.en.srt" },
        ] }] });
        await playMovie(r, EPISODE);
        r.server.next.push({ subtitle: 0 });
        await changeEpisodeTrack(r, "subtitle", 0);
        assert.deepEqual(playingTracks(r), ["file:42:audio:0", "file:42:subtitle:0"]);
        assert.deepEqual(episodeWrites(r).map(req => req.body), index === undefined ? [] : [{
            subtitle_track_index: 17, subtitle_mode: "always", subtitle_language: "eng", external_subtitle_path: "Harbor.en.srt",
            track_signature: { source: "external", language: "eng", label: "English", codec: "srt", forced: false, hearing_impaired: false },
        }]);
    }
});

test("EOF re-reads autoplay; unreadable or disabled settings never start a countdown", async () => {
    for (const unreadable of [false, true]) {
        const r = await autoplayRig(true);
        await playMovie(r, EPISODE);
        if (!unreadable) r.settings.overrides.set("playback.auto_play_next", false);
        if (unreadable) r.h.fake.script("/settings/values/effective?keys=playback.auto_play_next", problem(500, "internal_error", "Unavailable"));
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(15000);
        assert.equal(completion(r).countdown, undefined);
        assert.equal(bodies(r.h, "/start").length, 1);
        r.controller.destroy();
    }
});

// PlayerViewModel.setNextUpAutoPlayEnabled sets the local value and cancels the countdown before anything is saved
// (silo-apple 449ba47 PlayerViewModel.swift:4230-4239, PlayerSettings.swift:1107-1110) (#806 review).
test("turning Auto-play off on the finished card stops the countdown at once, before the save answers (#806)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10);
    const hold = r.h.fake.hold("/settings/values/playback.auto_play_next?scope=profile_device");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    assert.equal(completion(r).autoNext, false, "the toggle reads Off at once");
    assert.equal(completion(r).countdown, undefined, "and the countdown stops while the save is out");
    await r.h.clock.advance(3000);
    assert.equal(completion(r).countdown, undefined, "a running countdown would read 7 by now");
    hold.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).autoNext, false, "the save confirms Off");
    await r.h.clock.advance(15000);
    assert.equal(bodies(r.h, "/start").length, 1, "and nothing plays on its own");
    r.controller.destroy();
});

// Apple's PlayerSettingsFlusher keeps the local choice and retries transient failures on backoff (#810).
test("a transient Auto-play save failure on the finished card keeps Off, keeps the countdown stopped, and retries until saved (#810)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    r.h.fake.script("/settings/values/playback.auto_play_next?scope=profile_device", { status: 503, body: { error: "unavailable" } });
    r.controller.toggleAutoNext();
    await r.h.clock.advance(750);
    assert.equal(completion(r).autoNext, false, "local Off stays in effect after transient failure");
    assert.equal(completion(r).countdown, undefined, "countdown stays stopped while retrying");
    await r.h.clock.advance(1000);
    const writes = r.h.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next"));
    assert.equal(writes.length, 2, "retried after 1 s");
    assert.deepEqual(writes[1]?.body, { value: false }, "retry committed Off to the server");
    await r.h.clock.advance(11000);
    assert.equal(bodies(r.h, "/start").length, 1, "nothing plays on its own");
    r.controller.destroy();
});

test("Still Watching gates auto-play after N unattended advances, resets on viewer actions, and never gates at 0 (#796)", async () => {
    const ep1: PlayRequest = { contentId: "episode:s1e11", fileId: "42", title: "Harbor Lights chapter 1.1", startSeconds: 0, episode: true };
    const run = async (threshold: number, viewerActionOnEp2: boolean) => {
        const r = await episodeRig(undefined, undefined, () => threshold);
        const settings = new FakeSettings(r.h.fake);
        settings.remainingRows = true;
        settings.overrides.set("playback.auto_play_next", true);
        r.catalog.fileIds.set("episode:s1e11", "42");
        r.catalog.fileIds.set("episode:s1e12", "43");
        r.catalog.fileIds.set("episode:s1e13", "42");
        r.server.items.set("episode:s1e11", ["42"]);
        r.server.items.set("episode:s1e12", ["43"]);
        r.server.items.set("episode:s1e13", ["42"]);
        await playMovie(r, ep1);
        // Unattended advance 1: ep1 -> ep2.
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        assert.equal(completion(r).countdown, 10, "first episode counts down");
        await r.h.clock.advance(10_000);
        r.avplay.finishPrepare();
        await r.h.clock.advance(0);
        assert.equal(bodies(r.h, "/start").length, 2, "unattended advance started episode 2");
        if (viewerActionOnEp2) {
            r.controller.setPaused(true);
            r.controller.setPaused(false);
        }
        // Finish episode 2.
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        return r;
    };

    // Threshold 1 with no viewer action on episode 2: Up Next opens with no countdown and waits for Play Now.
    const gated = await run(1, false);
    assert.equal(completion(gated).state, "ready");
    assert.equal(completion(gated).next?.contentId, "episode:s1e13");
    assert.equal(completion(gated).countdown, undefined, "Still Watching gates the countdown after 1 unattended advance");
    await gated.h.clock.advance(15_000);
    assert.equal(bodies(gated.h, "/start").length, 2, "gated episode does not auto-play on its own");
    // Pressing Play Now advances manually and resets the guard.
    gated.controller.playNext();
    await gated.h.clock.advance(0);
    assert.equal(bodies(gated.h, "/start").length, 3, "Play Now still starts episode 3");
    gated.controller.destroy();

    // A viewer action (pause/play) on episode 2 resets the guard so episode 2 counts down normally.
    const reset = await run(1, true);
    assert.equal(completion(reset).countdown, 10, "viewer action reset the Still Watching count");
    await reset.h.clock.advance(10_000);
    assert.equal(bodies(reset.h, "/start").length, 3);
    reset.controller.destroy();

    // Threshold 0 (Off) never gates.
    const off = await run(0, false);
    assert.equal(completion(off).countdown, 10, "threshold 0 never gates");
    await off.h.clock.advance(10_000);
    assert.equal(bodies(off.h, "/start").length, 3);
    off.controller.destroy();
});

test("automatic intro and mid-file credits skips do not reset the Still Watching unattended streak (#796)", async () => {
    const ep1: PlayRequest = { contentId: "episode:s1e11", fileId: "42", title: "Harbor Lights chapter 1.1", startSeconds: 0, episode: true };
    const r = await episodeRig(undefined, undefined, () => 1);
    const settings = new FakeSettings(r.h.fake);
    settings.remainingRows = true;
    settings.overrides.set("playback.auto_play_next", true);
    settings.profile().set("playback.intro_skip_mode", "always");
    settings.profile().set("playback.auto_skip_credits", true);
    r.catalog.fileIds.set("episode:s1e11", "42");
    r.catalog.fileIds.set("episode:s1e12", "43");
    r.catalog.fileIds.set("episode:s1e13", "42");
    r.server.items.set("episode:s1e11", ["42"]);
    r.server.items.set("episode:s1e12", ["43"]);
    r.server.items.set("episode:s1e13", ["42"]);
    r.h.fake.scripted.set("/markers/files/43", [{ status: 200, body: { file_id: "43", marker_segments: [
        { kind: "intro", start_seconds: 10, end_seconds: 90 },
        { kind: "credits", start_seconds: 7000, end_seconds: 7060 },
    ] } }]);
    await playMovie(r, ep1);
    // Unattended advance 1: ep1 -> ep2.
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    await r.h.clock.advance(10_000);
    r.avplay.finishPrepare();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "unattended advance started episode 2");
    // Automatic intro skip and automatic mid-file credits skip on episode 2 must not count as viewer actions.
    r.avplay.tick(15_000);
    r.avplay.finishSeek();
    r.avplay.tick(7010_000);
    r.avplay.finishSeek();
    // Finish episode 2: Still Watching must still gate at threshold 1.
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    assert.equal(completion(r).countdown, undefined, "automatic marker skips preserve the unattended streak");
    await r.h.clock.advance(15_000);
    assert.equal(bodies(r.h, "/start").length, 2, "gated episode still waits for Play Now");
    r.controller.destroy();
});

test("manual audio and subtitle selection resets the Still Watching unattended streak (#796)", async () => {
    const ep1: PlayRequest = { contentId: "episode:s1e11", fileId: "42", title: "Harbor Lights chapter 1.1", startSeconds: 0, episode: true };
    for (const action of ["audio", "subtitle"] as const) {
        const r = await episodeRig(undefined, undefined, () => 1);
        const settings = new FakeSettings(r.h.fake);
        settings.remainingRows = true;
        settings.overrides.set("playback.auto_play_next", true);
        r.catalog.fileIds.set("episode:s1e11", "42");
        r.catalog.fileIds.set("episode:s1e12", "43");
        r.catalog.fileIds.set("episode:s1e13", "42");
        r.server.items.set("episode:s1e11", ["42"]);
        r.server.items.set("episode:s1e12", ["43"]);
        r.server.items.set("episode:s1e13", ["42"]);
        await playMovie(r, ep1);
        // Unattended advance 1: ep1 -> ep2.
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        await r.h.clock.advance(10_000);
        r.avplay.finishPrepare();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        const ep2View = last(r.views);
        assert.ok(ep2View.phase === "playing");
        if (action === "audio") {
            assert.equal(ep2View.tracks.audio.state, "ready");
            const otherAudio = ep2View.tracks.audio.choices[1];
            assert.ok(otherAudio !== undefined);
            r.controller.selectAudio(otherAudio.id);
            for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
            if (r.avplay.pendingPrepares > 0) r.avplay.finishPrepare();
            if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) r.avplay.finishSeek();
            for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
        } else {
            r.controller.selectSubtitle(ep2View.tracks.subtitles[0]?.id);
            for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
            if (r.avplay.pendingPrepares > 0) r.avplay.finishPrepare();
            if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) r.avplay.finishSeek();
            for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
        }
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        assert.equal(completion(r).countdown, 10, `manual ${action} selection resets Still Watching`);
        r.controller.destroy();
    }
});

test("a countdown that would have run out while Off is still saving plays nothing (#806)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10);
    const hold = r.h.fake.hold("/settings/values/playback.auto_play_next?scope=profile_device");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(11000);
    assert.equal(bodies(r.h, "/start").length, 1, "the 10 seconds passed with the save still out, and nothing played");
    hold.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, undefined, "the confirmed Off keeps it stopped");
    await r.h.clock.advance(15000);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

// An On Deck title is another title: Apple's nextUpPickAutoPlays is false for it (PlayerViewModel.swift:4061-4071), so On never counts down.
test("turning Auto-play on over an On Deck title starts no countdown and plays nothing (#806)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    const household = [...r.catalog.households.values()][0]!;
    household.sections = [{ id: "deck", sectionType: "continue_watching", title: "On Deck", items: ["movie:m0001", "movie:m0002"] }];
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    await playMovie(r, { ...MOVIE, contentId: "movie:m0001" });
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    // silo-apple 199deab1: On Deck stays in its own row and is never the Up Next pick.
    assert.equal(completion(r).next, undefined);
    assert.deepEqual(completion(r).deck?.map(item => item.contentId), ["movie:m0002"]);
    assert.equal(completion(r).countdown, undefined);
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    assert.equal(completion(r).autoNext, false);
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    assert.equal(completion(r).autoNext, true);
    assert.equal(completion(r).countdown, undefined, "On over an On Deck title starts no countdown");
    await r.h.clock.advance(15000);
    assert.equal(bodies(r.h, "/start").length, 1, "and nothing plays");
    r.controller.destroy();
});

test("turning Auto-play off and on over a Shuffle pick restarts its countdown and plays the pick (#806)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", current: { content_id: MOVIE.contentId }, next: { content_id: "movie-2" } } });
    r.h.fake.script("/shuffles/sh1/advance", { status: 200, body: { id: "sh1", current: { content_id: "movie-2" }, next: { content_id: "movie-2" } } });
    scriptParts(r, [{ file_id: "42", duration_seconds: 3000 }]);
    const secondDetail = { status: 200, body: { content_id: "movie-2", type: "movie", title: "Second", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } };
    r.h.fake.script("/watch/movie-2", secondDetail, secondDetail);
    r.server.items.set("movie-2", ["43"]);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1" });
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).status, "upNext.headingShuffle");
    assert.equal(completion(r).next?.contentId, "movie-2");
    assert.equal(completion(r).countdown, 10);
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, undefined, "Off stops the Shuffle countdown");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10, "On starts it again");
    await r.h.clock.advance(11000);
    assert.equal(bodies(r.h, "/start").length, 2, "and the pick plays");
    r.controller.destroy();
});

test("stopShuffling cancels the countdown, sends one DELETE /shuffles/{id}, and closes the player (#807)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", current: { content_id: MOVIE.contentId }, next: { content_id: "movie-2" } } }, { status: 204 });
    scriptParts(r, [{ file_id: "42", duration_seconds: 3000 }]);
    r.h.fake.script("/watch/movie-2", { status: 200, body: { content_id: "movie-2", type: "movie", title: "Second", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } });
    r.server.items.set("movie-2", ["43"]);
    await playMovie(r, { ...MOVIE, shuffleId: "sh1" });
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10);
    r.controller.stopShuffling();
    assert.equal(last(r.views).phase, "closed");
    assert.deepEqual(r.exits, ["back"]);
    await r.h.clock.advance(15000);
    assert.equal(bodies(r.h, "/start").length, 1, "countdown was cancelled and never started the next pick");
    const deletes = r.h.fake.requests.filter(request => request.method === "DELETE" && request.path === "/shuffles/sh1");
    assert.equal(deletes.length, 1, "exactly one DELETE /shuffles/sh1");
    r.controller.destroy();
});

test("a series page that fails leaves the finished card its show name, with no unhandled rejection", async () => {
    const r = await autoplayRig(false);
    const route = r.catalog.route.bind(r.catalog);
    let seriesReads = 0;
    r.catalog.route = (...args: Parameters<typeof route>) => {
        const path = args[1].split("?")[0];
        if (path === `/catalog/items/${encodeURIComponent("series:s1")}`) { seriesReads++; return { status: 404, body: { type: "about:blank", title: "Not found", status: 404 } }; }
        const reply = route(...args);
        return reply !== undefined && path === `/catalog/items/${encodeURIComponent("episode:s1e13")}` ? { ...reply, body: { ...reply.body as Record<string, unknown>, logo_url: undefined } } : reply;
    };
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => { rejections.push(reason); };
    process.on("unhandledRejection", onRejection);
    try {
        await playMovie(r, EPISODE);
        r.avplay.listener?.onstreamcompleted();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(seriesReads > 0, "the series page was read");
        assert.equal(completion(r).next?.seriesTitle, "Harbor Lights");
        assert.equal(completion(r).next?.logoUrl, undefined);
        assert.deepEqual(rejections, []);
    } finally {
        process.off("unhandledRejection", onRejection);
        r.controller.destroy();
    }
});

test("stopShuffling still closes the player with no unhandled rejection when DELETE fails (#807)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    r.h.fake.script("/shuffles/sh1", { status: 200, body: { id: "sh1", current: { content_id: MOVIE.contentId }, next: { content_id: "movie-2" } } }, { status: 500, body: { type: "about:blank", title: "Server error", status: 500 } });
    scriptParts(r, [{ file_id: "42", duration_seconds: 3000 }]);
    r.h.fake.script("/watch/movie-2", { status: 200, body: { content_id: "movie-2", type: "movie", title: "Second", versions: [{ file_id: "43", duration_seconds: 3000 }], user_data: { played: false } } });
    r.server.items.set("movie-2", ["43"]);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => { rejections.push(reason); };
    process.on("unhandledRejection", onRejection);
    try {
        await playMovie(r, { ...MOVIE, shuffleId: "sh1" });
        r.avplay.listener?.onstreamcompleted();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        r.controller.stopShuffling();
        assert.equal(last(r.views).phase, "closed");
        assert.deepEqual(r.exits, ["back"]);
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(r.h.fake.requests.filter(request => request.method === "DELETE" && request.path === "/shuffles/sh1").length, 1);
        assert.deepEqual(rejections, [], "failed delete produces no unhandled rejection");
    } finally {
        process.off("unhandledRejection", onRejection);
        r.controller.destroy();
    }
});

// The contract decoder keeps Auto-play only as Apple's profile and profile_device row (src/contracts/v2/settings.ts), the scope this
// toggle writes, so a server that offers it per profile alone gets no toggle and no device write it would refuse (#806 review).
test("a server that offers Auto-play per profile only shows no toggle and gets no device write (#806)", async () => {
    const r = await autoplayRig(true, undefined, undefined, ["profile"]);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.hud?.autoNext, undefined, "no Auto-play row in the player");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).autoNext, undefined, "and none on the finished card");
    assert.equal(r.h.fake.requests.some(request => request.method === "PUT" && request.path.includes("playback.auto_play_next")), false);
    r.controller.destroy();
});

// #806 round 2, Codex's sequence: a prompt-window settings read that starts while Off is saving answers with the old value after the save.
test("a settings read started while Off was saving cannot turn Auto-play back on after the save (#806)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    const watch = "/watch/" + encodeURIComponent(EPISODE.contentId);
    await playMovieWith(r, EPISODE, () => r.h.fake.script(watch, problem(500, "internal_error", "Unavailable")));
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    const put = r.h.fake.hold("/settings/values/playback.auto_play_next?scope=profile_device");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    // The retry's read is answered with the value from before the save, and that answer is held until after the save completes.
    const stale = r.h.fake.hold("/settings/values/effective?keys=playback.auto_play_next");
    r.h.fake.script("/settings/values/effective?keys=playback.auto_play_next", { status: 200, body: { revision: 24, items: [{ key: "playback.auto_play_next", value: true, source: "profile", definition_revision: 24 }] } });
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    put.release();
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    const saved = last(r.views);
    assert.ok(saved.phase === "playing");
    assert.equal(saved.hud?.autoNext, false, "the save confirmed Off");
    stale.release();
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    const after = last(r.views);
    assert.ok(after.phase === "playing");
    assert.equal(after.hud?.autoNext, false, "the read that started before the save finished does not bring On back");
    assert.equal(after.upNext?.countdown, undefined, "nor the countdown");
    r.controller.destroy();
});

// #806 round 3: a read that starts after the press and answers before the write cannot apply the value from before the press.
test("a settings read that answers while Off is still saving cannot turn Auto-play back on (#806)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    const watch = "/watch/" + encodeURIComponent(EPISODE.contentId);
    await playMovieWith(r, EPISODE, () => r.h.fake.script(watch, problem(500, "internal_error", "Unavailable")));
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    const put = r.h.fake.hold("/settings/values/playback.auto_play_next?scope=profile_device");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    const stale = r.h.fake.hold("/settings/values/effective?keys=playback.auto_play_next");
    r.h.fake.script("/settings/values/effective?keys=playback.auto_play_next", { status: 200, body: { revision: 24, items: [{ key: "playback.auto_play_next", value: true, source: "profile", definition_revision: 24 }] } });
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    stale.release();
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    const during = last(r.views);
    assert.ok(during.phase === "playing");
    assert.equal(during.hud?.autoNext, false, "the read that answered before the save does not bring On back");
    assert.equal(during.upNext?.countdown, undefined, "nor the countdown");
    put.release();
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    const saved = last(r.views);
    assert.ok(saved.phase === "playing");
    assert.equal(saved.hud?.autoNext, false, "and the save confirms Off");
    r.controller.destroy();
});

// Unsettled flusher writes win over stale discovery reads that return or fail while the write is queued or retrying (#810).
test("a stale discovery read during a queued or retrying Off write cannot restore On (#810)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    const watch = "/watch/" + encodeURIComponent(EPISODE.contentId);
    await playMovieWith(r, EPISODE, () => r.h.fake.script(watch, problem(500, "internal_error", "Unavailable")));
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.h.fake.script("/settings/values/playback.auto_play_next?scope=profile_device", { status: 503, body: { error: "unavailable" } });
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    const staleRead = r.h.fake.hold("/settings/values/effective?keys=playback.auto_play_next");
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(750);
    staleRead.release();
    await r.h.clock.advance(0);
    const after = last(r.views);
    assert.ok(after.phase === "playing");
    assert.equal(after.hud?.autoNext, false, "unsettled Off stays ahead of the stale On read");
    r.controller.destroy();
});

// #806/#810: a debounced Off write commits cleanly and keeps the countdown stopped.
test("a debounced Off save on the finished card commits and keeps the countdown stopped (#806)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10);
    r.controller.toggleAutoNext();
    await r.h.clock.advance(750);
    assert.equal(r.h.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next")).length, 1, "the write went through");
    assert.equal(completion(r).autoNext, false, "Off stays");
    assert.equal(completion(r).countdown, undefined, "and the countdown does not restart");
    await r.h.clock.advance(15000);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

test("turning Auto-play on on the finished card starts the countdown before the save answers (#806)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", false);
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    assert.equal(completion(r).countdown, undefined);
    const put = r.h.fake.hold("/settings/values/playback.auto_play_next?scope=profile_device");
    r.controller.toggleAutoNext();
    await r.h.clock.advance(0);
    assert.equal(completion(r).autoNext, true);
    assert.equal(completion(r).countdown, 10, "On counts down at once, with the write still out");
    put.release();
    await r.h.clock.advance(0);
    r.controller.destroy();
});

test("a permanent 403 refusal on Auto-play drops the write without retrying or showing a player error (#810)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r, EPISODE);
    r.h.fake.script("/settings/values/playback.auto_play_next?scope=profile_device", problem(403, "forbidden", "Unavailable"));
    r.controller.toggleAutoNext();
    await r.h.clock.advance(750);
    await r.h.clock.advance(60_000);
    assert.equal(r.h.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next")).length, 1, "permanent refusal is never retried");
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.hud?.message ?? "", "", "player shows no error on refusal");
    r.controller.destroy();
});

test("internal countdown teardown never publishes a manual Play Now frame", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10);
    const offset = r.views.length;
    r.controller.back();
    assert.equal(r.views.slice(offset).some(view => view.phase === "completion" && view.countdown === undefined), false);
    r.controller.destroy();
});

test("late EOF preference answers cannot revive playback after Back or profile change", async () => {
    for (const action of ["back", "profile"] as const) {
        const r = await autoplayRig(true);
        await playMovie(r, EPISODE);
        const hold = r.h.fake.hold("/settings/values/effective?keys=playback.auto_play_next");
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        if (action === "back") r.controller.back();
        else r.h.core.profiles.clear();
        hold.release();
        await r.h.clock.advance(15000);
        assert.equal(last(r.views).phase, "closed");
        assert.equal(bodies(r.h, "/start").length, 1);
        r.controller.destroy();
    }
});

test("a paused rewind out of the prompt window restores the full video rectangle", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    const duration = view.durationSeconds!;
    r.avplay.tick((duration - 25) * 1000);
    await r.h.clock.advance(0);
    assert.ok("upNext" in last(r.views));
    r.controller.setPaused(true);
    r.controller.seekToSeconds(duration - 55);
    r.avplay.finishSeek();
    assert.equal(last(r.views).phase, "paused");
    assert.equal("upNext" in last(r.views), false);
    assert.deepEqual(r.avplay.displayRects.at(-1), [0, 0, 1920, 1080]);
    r.controller.destroy();
});

for (const preEnd of [false, true]) {
    test(`a playable On Deck choice is available before a later detail resolves (${preEnd ? "pre-end" : "EOF"})`, async () => {
        const r = await autoplayRig(true);
        const household = [...r.catalog.households.values()][0]!;
        household.sections = [{ id: "deck", sectionType: "continue_watching", title: "On Deck", items: ["movie:m0001", "movie:m0002", "movie:m0003"] }];
        r.catalog.fileIds.set("movie:m0001", "42");
        r.catalog.fileIds.set("movie:m0002", "43");
        r.server.items.set("movie:m0001", ["42"]);
        r.server.items.set("movie:m0002", ["43"]);
        const held = r.h.fake.hold(operations.watchDetail("movie:m0003").path);
        await playMovie(r, { ...MOVIE, contentId: "movie:m0001" });
        const view = last(r.views);
        assert.ok(view.phase === "playing");
        if (preEnd) r.avplay.tick((view.durationSeconds! - 20) * 1000);
        else r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        const ready = last(r.views);
        if (preEnd) assert.ok("upNext" in ready);
        else assert.equal(completion(r).state, "ready");
        // silo-apple 199deab1: the choice is the On Deck card itself, not an Up Next pick taken from On Deck.
        const choice = preEnd ? (ready.phase === "playing" ? ready.upNext?.deck[0] : undefined) : completion(r).deck?.[0];
        assert.equal(choice?.contentId, "movie:m0002");
        r.controller.playNext(choice);
        await r.h.clock.advance(0);
        assert.equal(bodies(r.h, "/start").length, 2);
        held.release();
        r.controller.destroy();
    });
}

async function nextUpOffRig() {
    const r = await creditsAutoplayRig(true, false);
    r.settings.revision = 33;
    r.settings.profile().set("playback.next_up_enabled", false);
    return r;
}

test("Show Next Up Off suppresses the automatic panel but leaves manual Play Next Up available without a countdown", async () => {
    const r = await nextUpOffRig();
    const id = await playMovie(r, EPISODE);
    r.avplay.tick(7190_000);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.episodes);
    assert.equal(view.nextButton, "episode");
    assert.equal(view.upNext, undefined);
    assert.equal(view.hud?.autoNext, undefined);
    r.controller.showUpNext();
    assert.equal(upNext(r).next?.contentId, "episode:s1e13");
    assert.equal(upNext(r).countdown, undefined);
    r.avplay.tick(7199_900);
    await r.h.clock.advance(15_000);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.playNext();
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, `/playback/${id}`)).position, 7199.9);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, "43");
    r.controller.destroy();
});

test("Show Next Up Off closes once at natural EOF without an end card, even with manual Up Next open", async () => {
    for (const manual of [false, true]) {
        const r = await nextUpOffRig();
        const id = await playMovie(r, EPISODE);
        if (manual) r.controller.showUpNext();
        r.avplay.tick(7199_000);
        await r.h.clock.advance(0);
        if (manual) assert.equal(upNext(r).countdown, undefined);
        const reads = watchReads(r);
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(15_000);
        assert.deepEqual(r.exits, ["end:completed"]);
        assert.equal(last(r.views).phase, "closed");
        assert.equal(r.views.some(view => view.phase === "completion"), false);
        assert.equal(watchReads(r), reads);
        assert.equal(only(bodies(r.h, `/playback/${id}`)).position, 7199);
        assert.equal(bodies(r.h, "/start").length, 1);
        r.controller.destroy();
    }
});

test("Show Next Up Off lets Skip Credits seek to the end without opening a panel", async () => {
    const r = await nextUpOffRig();
    r.settings.profile().set("playback.auto_skip_credits", true);
    r.h.fake.script("/markers/files/42", { status: 200, body: { file_id: "42", marker_segments: [
        { kind: "credits", start_seconds: 7140, end_seconds: 7200 },
    ] } });
    await playMovie(r, EPISODE);
    await r.h.clock.advance(0);
    r.avplay.tick(7140_000);
    assert.ok(r.avplay.calls.includes("seekTo 7200000"));
    r.avplay.finishSeek();
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(r.views.some(view => "upNext" in view || view.phase === "completion"), false);
    assert.deepEqual(r.exits, ["end:completed"]);
    r.controller.destroy();
});

test("Show Next Up Off still offers Keep Watching when an episode stops early", async () => {
    const r = await nextUpOffRig();
    await playMovie(r, EPISODE);
    r.avplay.tick(600_000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(15_000);
    assert.equal(completion(r).offersKeepWatching, true);
    assert.equal(completion(r).countdown, undefined);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start")[1]?.start_position, 600);
    r.controller.destroy();
});

// silo-apple ef63b056: nothing follows a local trailer or other extra, so its end closes the player, as with Show Next Up Off.
const EXTRA: PlayRequest = { contentId: "extra:1", fileId: "42", title: "Official Trailer", startSeconds: 0, extra: true };

async function extraRig(autoPlay: boolean, autoSkipCredits = false) {
    const r = await creditsAutoplayRig(autoPlay, autoSkipCredits);
    r.settings.revision = 33;
    r.settings.profile().set("playback.next_up_enabled", true);
    r.catalog.fileIds.set(EXTRA.contentId, "42");
    r.server.items.set(EXTRA.contentId, ["42"]);
    // On Deck reads the playing item first, and stops there unless the server knows it.
    r.h.fake.script("/watch/extra%3A1", ...Array.from({ length: 6 }, () => pickAnswer(EXTRA.contentId, EXTRA.title, "42")));
    return r;
}

/** Nothing was offered after the extra, and nothing was read to offer it. */
function assertNothingFollows(r: Rig): void {
    assert.equal(r.views.some(view => "episodes" in view || "upNext" in view), false, "no Up Next button or panel");
    assert.deepEqual(r.h.fake.requests.map(q => q.path).filter(path => path.startsWith("/home/sections") || path.includes("/seasons")), [], "no On Deck or next-episode read");
}

for (const autoPlay of [true, false]) test(`an extra that plays to its end closes without an end card, with Auto-play ${autoPlay ? "on" : "off"} (#1350)`, async () => {
    const r = await extraRig(autoPlay);
    const id = await playMovie(r, EXTRA);
    await r.h.clock.advance(0);
    r.controller.showUpNext();
    for (const seconds of [60, 7180, 7199]) {
        r.avplay.tick(seconds * 1000);
        await r.h.clock.advance(0);
    }
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(15_000);
    assert.deepEqual(r.exits, ["end:completed"]);
    assert.equal(last(r.views).phase, "closed");
    assert.equal(r.views.some(view => view.phase === "completion"), false);
    assertNothingFollows(r);
    assert.equal(only(bodies(r.h, `/playback/${id}`)).position, 7199);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

for (const automatic of [true, false]) test(`${automatic ? "automatic" : "manual"} Skip Credits on an extra seeks to the end of the credits (#1350)`, async () => {
    const r = await extraRig(true, automatic);
    r.h.fake.script("/markers/files/42", { status: 200, body: { file_id: "42", marker_segments: [
        { kind: "credits", start_seconds: 7140, end_seconds: 7200 },
    ] } });
    await playMovie(r, EXTRA);
    await r.h.clock.advance(0);
    r.avplay.tick(7140_000);
    if (!automatic) r.controller.skipCredits(7200);
    assert.equal(r.avplay.calls.at(-1), "seekTo 7200000");
    r.avplay.finishSeek();
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assertNothingFollows(r);
    assert.deepEqual(r.exits, ["end:completed"]);
    r.controller.destroy();
});

test("an extra that stops early offers Keep Watching without On Deck, and its later end closes (#1350)", async () => {
    const r = await extraRig(true);
    await playMovie(r, EXTRA);
    r.avplay.tick(600_000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(15_000);
    const stopped = completion(r);
    assert.equal(stopped.state, "ready");
    assert.equal(stopped.offersKeepWatching, true);
    assert.equal(stopped.next, undefined);
    assert.equal(stopped.deck, undefined);
    assert.deepEqual(r.exits, []);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start")[1]?.start_position, 600);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.tick(7199_000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["end:completed"]);
    assertNothingFollows(r);
    r.controller.destroy();
});

test("an extra that ends while a quality change is pending closes once the change settles (#1350)", async () => {
    const r = await extraRig(true);
    r.server.next.push({ availableQualities: [{ label: "1080p-medium", height: 1080, bitrate_kbps: 6000, preserves_source: false }] });
    const id = await playMovie(r, EXTRA);
    const response = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push({ terminal: "adaptation_unavailable" });
    r.controller.selectQuality("1080p-medium");
    await r.h.clock.advance(0);
    r.avplay.tick(7199_000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, [], "the end waits for the change");
    response.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["end:completed"]);
    assert.equal(r.views.some(view => view.phase === "completion"), false);
    assertNothingFollows(r);
    r.controller.destroy();
});

test("an extra whose playback fails keeps the error page's Retry, and the retried extra still closes at its end (#1350)", async () => {
    const r = await extraRig(true);
    await playMovie(r, EXTRA);
    r.avplay.tick(120_000);
    r.server.next.push(...Array.from({ length: 3 }, () => ({ timeline: { source_start_seconds: 120, player_start_seconds: 120, timeline_offset_seconds: 0 } })));
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await r.h.clock.advance(0);
    for (let failure = 0; failure < 3; failure++) {
        r.avplay.finishPrepare("UnknownError");
        await r.h.clock.advance(0);
    }
    const failed = last(r.views);
    assert.ok(failed.phase === "error" && failed.error.kind === "playback_failed" && failed.retryable);
    r.controller.retryCompletion();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start")[1]?.start_position, 120);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.tick(7199_000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["end:completed"]);
    assertNothingFollows(r);
    r.controller.destroy();
});

test("Show Next Up Off leaves Shuffle's countdown to Auto-play", async () => {
    for (const enabled of [true, false]) {
        const r = await nextUpOffRig();
        r.settings.overrides.set("playback.auto_play_next", enabled);
        scriptParts(r, [{ file_id: "42", duration_seconds: 7200 }]);
        r.h.fake.script("/shuffles/sh1", shuffleAnswer(MOVIE.contentId, "movie-2"));
        r.h.fake.script("/watch/movie-2", pickAnswer("movie-2", "Second", "43"));
        await playMovie(r, { ...MOVIE, shuffleId: "sh1" });
        r.avplay.tick(7180_000);
        await r.h.clock.advance(0);
        assert.equal(upNext(r).next?.contentId, "movie-2");
        assert.equal(upNext(r).countdown, enabled ? 20 : undefined);
        r.controller.destroy();
    }
});

test("an unanswered Show Next Up read cannot start the next episode unattended", async () => {
    const r = await nextUpOffRig();
    r.h.fake.script("/settings/values/effective?keys=playback.next_up_enabled", problem(500, "internal_error", "Unavailable"));
    await playMovie(r, EPISODE);
    r.avplay.tick(7199_000);
    await r.h.clock.advance(0);
    assert.equal(upNext(r).countdown, undefined);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(15_000);
    assert.equal(completion(r).countdown, undefined);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

test("revision 32 keeps the timed prompt and never reads Show Next Up Off", async () => {
    const r = await creditsAutoplayRig(true, false);
    r.settings.revision = 32;
    await playMovie(r, EPISODE);
    r.avplay.tick(7180_000);
    await r.h.clock.advance(0);
    assert.equal(upNext(r).countdown, 20);
    assert.equal(r.h.fake.requests.some(request => request.path.includes("playback.next_up_enabled")), false);
    r.controller.destroy();
});

test("Up Next appears at Apple's default 30 seconds and Keep Watching suppresses redisplay", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    const duration = view.durationSeconds!;
    r.avplay.tick((duration - 31) * 1000);
    await r.h.clock.advance(0);
    assert.equal("upNext" in last(r.views), false);
    r.avplay.tick((duration - 30) * 1000);
    await r.h.clock.advance(0);
    assert.ok("upNext" in last(r.views), "panel should appear before EOF");
    const shown = last(r.views);
    assert.ok(shown.phase === "playing");
    assert.deepEqual([shown.upNext?.countdown, shown.upNext?.countdownTotal], [30, 30], "the ring runs over the prompt's 30 seconds (Apple's nextUpPromptSeconds)");
    r.controller.cancelAutoplay();
    r.avplay.tick((duration - 10) * 1000);
    await r.h.clock.advance(0);
    assert.equal("upNext" in last(r.views), false);
    r.controller.destroy();
});

test("the in-player Auto-play switch and Next episode follow each other's device changes", async () => {
    const r = await episodeRig();
    const server = new FakeSettings(r.h.fake);
    server.revision = 33;
    server.remainingRows = true;
    server.profile().set("playback.next_up_enabled", false);
    const settings = new SettingsState(r.h.core.session, () => undefined, r.h.clock);
    try {
        await settings.load();
        assert.equal(settings.nextEpisodeMode(), "off");
        await settings.setNextEpisodeMode("ask");
        await playMovie(r, EPISODE);
        const view = last(r.views);
        assert.ok(view.phase === "playing");
        assert.equal(view.hud?.autoNext, false);
        const before = r.h.fake.requests.length;
        r.controller.toggleAutoNext();
        await r.h.clock.advance(750);
        await settings.load();
        assert.equal(settings.error, undefined);
        assert.equal(settings.nextEpisodeMode(), "autoPlay");
        assert.deepEqual(r.h.fake.requests.slice(before).filter(request => request.method === "PUT").map(request => [request.path, request.body]), [
            ["/settings/values/playback.auto_play_next?scope=profile_device", { value: true }],
        ]);
    } finally { settings.stop(); r.controller.destroy(); }
});

test("a saved Show Next Up value changes the before-end prompt time", async () => {
    const r = await autoplayRig(false, 30);
    r.settings.overrides.delete(NEXT_UP_KEY);
    r.settings.remainingRows = true;
    r.settings.profile().set(NEXT_UP_KEY, 30);
    const settings = new SettingsState(r.h.core.session, () => undefined, r.h.clock);
    await settings.load();
    assert.equal(settings.error, undefined);
    await settings.save(NEXT_UP_KEY, 60);
    assert.equal(settings.error, undefined);
    assert.equal(r.settings.device("p-owner", r.h.core.session.http.deviceId).get(NEXT_UP_KEY), 60);
    assert.equal(r.settings.profile().get(NEXT_UP_KEY), 30);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    r.avplay.tick((view.durationSeconds! - 61) * 1000);
    await r.h.clock.advance(0);
    assert.equal("upNext" in last(r.views), false);
    r.avplay.tick((view.durationSeconds! - 60) * 1000);
    await r.h.clock.advance(0);
    assert.ok("upNext" in last(r.views));
    settings.stop();
    r.controller.destroy();
});

test("all tvOS prompt choices use the effective setting, including At end", async () => {
    for (const seconds of [0, 10, 30, 60, 120]) {
        const r = await autoplayRig(false, seconds);
        await playMovie(r, EPISODE);
        const view = last(r.views);
        assert.ok(view.phase === "playing");
        r.avplay.tick((view.durationSeconds! - seconds - 1) * 1000);
        await r.h.clock.advance(0);
        assert.equal("upNext" in last(r.views), false);
        r.avplay.tick((view.durationSeconds! - Math.max(1, seconds)) * 1000);
        await r.h.clock.advance(0);
        assert.equal("upNext" in last(r.views), seconds > 0, String(seconds));
        r.controller.destroy();
    }
});

test("a delayed prompt cannot appear after seeking out of its window, and an open panel clears", async () => {
    const r = await autoplayRig(false);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    const hold = r.h.fake.hold("/watch/" + encodeURIComponent(EPISODE.contentId));
    r.avplay.tick((view.durationSeconds! - 20) * 1000);
    await r.h.clock.advance(0);
    r.avplay.tick(100000);
    hold.release();
    await r.h.clock.advance(0);
    assert.equal("upNext" in last(r.views), false);
    r.avplay.tick((view.durationSeconds! - 20) * 1000);
    await r.h.clock.advance(0);
    assert.ok("upNext" in last(r.views));
    r.avplay.tick(100000);
    assert.equal("upNext" in last(r.views), false);
    assert.deepEqual(r.avplay.displayRects.at(-1), [0, 0, 1920, 1080]);
    r.controller.destroy();
});

// TVPlayerTransportCluster.swift:96-103 at 9cf66a72 keeps On Deck separate from the Next episode button.
test("a movie with On Deck items keeps On Deck without offering Next episode", async () => {
    const r = await autoplayRig(false);
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    await playMovie(r, { ...MOVIE, contentId: "movie:m0001", fileId: "42", title: "Movie 0001" });
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.episodes, true, "the On Deck read ran at the first frame and found items");
    assert.equal(view.nextButton, undefined, "a film has no next episode");
    assert.equal("upNext" in view, false, "far from the end nothing opens by itself");
    assert.ok(r.h.fake.requests.some(q => q.path.startsWith("/home/sections")), "the On Deck read went out without Up Next being opened");
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    const opened = last(r.views);
    assert.ok(opened.phase === "playing");
    assert.equal(opened.upNext?.loading, undefined, "the first-frame read had already settled");
    // silo-apple 199deab1: a film offers On Deck in its own row, never its first item as Up Next.
    assert.equal(opened.upNext?.next, undefined, "a film offers no Up Next pick");
    assert.equal(opened.upNext?.status, "More To Watch", "the prompt before the end credits offers more to watch");
    assert.ok((opened.upNext?.deck.length ?? 0) > 0);
    assert.equal(opened.upNext?.deck.some(item => item.contentId === "movie:m0001"), false, "the playing film is not in its own deck");
    r.controller.destroy();
});

test("a film with nothing On Deck hides Show Up Next once the first-frame read settles (#698)", async () => {
    const r = await autoplayRig(false);
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    for (const section of r.catalog.households.get("p-owner")?.sections ?? []) section.items.length = 0;
    await playMovie(r, { ...MOVIE, contentId: "movie:m0001", fileId: "42", title: "Movie 0001" });
    await r.h.clock.advance(0);
    assert.ok(r.h.fake.requests.some(q => q.path.startsWith("/home/sections")), "the On Deck read ran");
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.notEqual(view.episodes, true, "an empty settled deck hides the button");
    r.controller.destroy();
});

test("an On Deck read that fails after the episode retry is still read again in the prompt window (#698)", async () => {
    const r = await autoplayRig(false);
    r.catalog.households.get("p-owner")?.sections.find(section => section.id === "continue_watching")?.items.unshift("episode:s2e11");
    const watch = "/watch/" + encodeURIComponent(EPISODE.contentId);
    const sections = "/home/sections?image_size=small";
    // The first-frame episode read fails; On Deck's read is still out when the window opens, and fails after the episode retry.
    const held = await playMovieWith(r, EPISODE, () => { r.h.fake.script(watch, problem(500, "internal_error", "Unavailable")); const hold = r.h.fake.hold(sections); r.h.fake.script(sections, problem(500, "internal_error", "Unavailable")); return hold; });
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    held.release();
    await r.h.clock.advance(0);
    const reads = r.h.fake.requests.filter(q => q.path === sections).length;
    r.avplay.tick((view.durationSeconds - 24) * 1000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(q => q.path === sections).length, reads + 1, "On Deck is read once more");
    const prompt = last(r.views);
    assert.ok(prompt.phase === "playing");
    assert.ok(prompt.upNext?.deck.some(item => item.contentId === "episode:s2e11"), "and its items appear");
    r.controller.destroy();
});

test("a film's failed first-frame On Deck read is read again when the prompt window opens, without opening Up Next (#698)", async () => {
    const r = await autoplayRig(false);
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    const sections = "/home/sections?image_size=small";
    await playMovieWith(r, { ...MOVIE, contentId: "movie:m0001", fileId: "42", title: "Movie 0001" }, () => r.h.fake.script(sections, problem(500, "internal_error", "Unavailable")));
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    assert.equal(r.h.fake.requests.filter(q => q.path === sections).length, 1);
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(q => q.path === sections).length, 2, "the prompt window read On Deck again");
    const prompt = last(r.views);
    assert.ok(prompt.phase === "playing");
    assert.ok((prompt.upNext?.deck.length ?? 0) > 0, "On Deck appears");
    assert.equal(prompt.upNext?.next, undefined, "On Deck stays in its own row (silo-apple 199deab1)");
    r.controller.destroy();
});

const filmRequest = { ...MOVIE, contentId: "movie:m0001", fileId: "42", title: "Movie 0001" };
async function filmRig(): Promise<Rig> {
    const r = await autoplayRig(false);
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    return r;
}
const sectionReads = (r: Rig): number => r.h.fake.requests.filter(q => q.path === "/home/sections?image_size=small").length;

// Apple's canShowNextUpScreen (PlayerViewModel.swift:1598-1603) has no failure term: a failed On Deck read empties the list and the button hides.
test("a film hides Show Up Next once its On Deck read and the window retry have both failed (#736)", async () => {
    const r = await filmRig();
    const unavailable = problem(500, "internal_error", "Unavailable");
    await playMovieWith(r, filmRequest, () => r.h.fake.script("/home/sections?image_size=small", unavailable, unavailable));
    await r.h.clock.advance(0);
    const first = last(r.views);
    assert.ok(first.phase === "playing" && first.durationSeconds !== undefined);
    assert.equal(first.episodes, true, "after one failure the button stays, so the window can retry");
    r.avplay.tick((first.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    assert.equal(sectionReads(r), 2);
    const after = last(r.views);
    assert.ok(after.phase === "playing");
    assert.notEqual(after.episodes, true, "the retry failed too, so the film has nothing to offer");
    assert.equal("upNext" in after, false);
    r.controller.destroy();
});

test("leaving the prompt window and coming back sends no further Up Next reads (#736)", async () => {
    const r = await filmRig();
    const unavailable = problem(500, "internal_error", "Unavailable");
    await playMovieWith(r, filmRequest, () => r.h.fake.script("/home/sections?image_size=small", unavailable, unavailable, unavailable));
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    assert.equal(sectionReads(r), 2);
    r.controller.seekToSeconds(view.durationSeconds - 300);
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.tick((view.durationSeconds - 300) * 1000);
    await r.h.clock.advance(0);
    r.controller.seekToSeconds(view.durationSeconds - 20);
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    for (const left of [20, 15, 10]) {
        r.avplay.tick((view.durationSeconds - left) * 1000);
        await r.h.clock.advance(0);
    }
    assert.equal(sectionReads(r), 2, "the window retry happened once for this item");
    r.controller.destroy();
});

test("a manual Up Next retry and the window retry read each part at most once more (#736)", async () => {
    const r = await autoplayRig(false);
    // Each part fails at a read only it makes: the episode at its season list, On Deck at the home sections.
    const episodePart = "/catalog/series/series%3As1/seasons?image_size=small";
    const deckPart = "/home/sections?image_size=small";
    const unavailable = problem(500, "internal_error", "Unavailable");
    const reads = (): { episode: number; deck: number } => ({ episode: r.h.fake.requests.filter(q => q.path === episodePart).length, deck: r.h.fake.requests.filter(q => q.path === deckPart).length });
    await playMovieWith(r, EPISODE, () => {
        r.h.fake.script(episodePart, ...Array.from({ length: 10 }, () => unavailable));
        r.h.fake.script(deckPart, ...Array.from({ length: 10 }, () => unavailable));
    });
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    assert.deepEqual(reads(), { episode: 1, deck: 1 }, "the first frame read each part once");
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    assert.deepEqual(reads(), { episode: 2, deck: 2 }, "opening Up Next retried each part once");
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    assert.deepEqual(reads(), { episode: 2, deck: 2 }, "pressing again sends no further manual retry");
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    assert.deepEqual(reads(), { episode: 3, deck: 3 }, "the window retried each part once");
    for (const left of [24, 20, 15, 10]) {
        r.avplay.tick((view.durationSeconds - left) * 1000);
        await r.h.clock.advance(0);
    }
    assert.deepEqual(reads(), { episode: 3, deck: 3 }, "and nothing more");
    const end = last(r.views);
    assert.equal(end.phase === "playing" && end.episodes, true, "an episode keeps Show Up Next with every retry used");
    r.controller.destroy();
});

test("a film's Show Up Next hides and its panel closes once the manual retry fails too, and further presses read nothing (#736)", async () => {
    const r = await filmRig();
    const unavailable = problem(500, "internal_error", "Unavailable");
    await playMovieWith(r, filmRequest, () => r.h.fake.script("/home/sections?image_size=small", unavailable, unavailable, unavailable));
    await r.h.clock.advance(0);
    const opened = last(r.views);
    assert.equal(opened.phase === "playing" && opened.episodes, true);
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    assert.equal(sectionReads(r), 2);
    const after = last(r.views);
    assert.ok(after.phase === "playing");
    assert.notEqual(after.episodes, true, "the button hides: nothing more can be offered");
    assert.equal("upNext" in after, false, "the failed panel closes");
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    assert.equal(sectionReads(r), 2, "another press sends no read");
    assert.equal("upNext" in last(r.views), false, "and opens no panel");
    // The prompt window later finds the read already retried: no read goes out, and the button does not flicker back while one loads.
    const playing = last(r.views);
    assert.ok(playing.phase === "playing" && playing.durationSeconds !== undefined);
    const views = r.views.length;
    r.avplay.tick((playing.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    assert.equal(sectionReads(r), 2, "the window sends no read");
    assert.deepEqual(r.views.slice(views).filter(view => view.phase === "playing" && view.episodes === true), [], "Show Up Next never reappears");
    // Kody (#740): dismissed afterwards, the film still offers nothing.
    r.controller.cancelAutoplay();
    await r.h.clock.advance(0);
    const dismissed = last(r.views);
    assert.ok(dismissed.phase === "playing");
    assert.notEqual(dismissed.episodes, true);
    assert.equal("upNext" in dismissed, false);
    r.controller.destroy();
});

test("a film's Up Next opened while its first On Deck read is out shows nothing next, as on Apple TV, and keeps the button for one retry (#736, #741)", async () => {
    const r = await filmRig();
    const hold = await playMovieWith(r, filmRequest, () => { const held = r.h.fake.hold("/home/sections?image_size=small"); r.h.fake.script("/home/sections?image_size=small", problem(500, "internal_error", "Unavailable")); return held; });
    await r.h.clock.advance(0);
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    hold.release();
    await r.h.clock.advance(0);
    const failed = last(r.views);
    assert.ok(failed.phase === "playing");
    assert.equal(failed.upNext?.loading, undefined);
    // PlayerViewModel.loadNextUpOnDeckItems (silo-apple main 71a3beb9): a film's failed On Deck read empties the deck and sets no
    // lookup error, so the panel reads Apple's upNext.noNext rather than the next-episode failure line (#741).
    assert.equal(failed.upNext?.failed, undefined, "a film's On Deck failure is not a failed lookup");
    assert.deepEqual(failed.upNext?.deck, []);
    assert.notEqual(failed.upNext?.status, "Nothing to watch next");
    assert.equal(failed.episodes, true, "after one failure the button stays, so a retry can still recover");
    r.controller.destroy();
});

for (const state of ["dismissed", "hidden"] as const) {
    test(`no window retry fires while the prompt is ${state} (#736)`, async () => {
        const r = await filmRig();
        const unavailable = problem(500, "internal_error", "Unavailable");
        const hold = await playMovieWith(r, filmRequest, () => { const held = r.h.fake.hold("/home/sections?image_size=small"); r.h.fake.script("/home/sections?image_size=small", unavailable, unavailable); return held; });
        await r.h.clock.advance(0);
        const view = last(r.views);
        assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
        r.avplay.tick((view.durationSeconds - 25) * 1000);
        await r.h.clock.advance(0);
        if (state === "dismissed") r.controller.cancelAutoplay();
        else r.controller.suspend();
        hold.release();
        await r.h.clock.advance(0);
        for (const left of [24, 20, 15]) {
            r.avplay.tick((view.durationSeconds - left) * 1000);
            await r.h.clock.advance(0);
        }
        assert.equal(sectionReads(r), 1, "the failed read is not retried");
        r.controller.destroy();
    });
}

test("failed Up Next reads are read again only once in the prompt window (#698)", async () => {
    const r = await autoplayRig(false);
    const watch = "/watch/" + encodeURIComponent(EPISODE.contentId);
    const unavailable = problem(500, "internal_error", "Unavailable");
    // Every read of the playing episode fails: the first frame's episode and On Deck reads, then both window retries.
    await playMovieWith(r, EPISODE, () => r.h.fake.script(watch, unavailable, unavailable, unavailable, unavailable));
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    const before = r.h.fake.requests.length;
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    const retried = r.h.fake.requests.length;
    assert.equal(r.h.fake.requests.slice(before).filter(q => q.path === watch).length, 2, "each failed read is retried once");
    for (const left of [24, 20, 15, 10]) {
        r.avplay.tick((view.durationSeconds - left) * 1000);
        await r.h.clock.advance(0);
    }
    assert.deepEqual(r.h.fake.requests.slice(retried).map(q => q.path), [], "later ticks in the window send no more reads");
    r.controller.destroy();
});

test("a next-episode read that fails at the first frame is read again when the prompt window opens (#698)", async () => {
    const r = await autoplayRig(false);
    const path = "/watch/" + encodeURIComponent(EPISODE.contentId);
    await playMovieWith(r, EPISODE, () => r.h.fake.script(path, problem(500, "internal_error", "Unavailable")));
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    assert.equal("upNext" in view, false);
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    const prompt = last(r.views);
    assert.ok(prompt.phase === "playing");
    assert.equal(prompt.upNext?.failed, undefined);
    assert.equal(prompt.upNext?.next?.contentId, "episode:s1e13", "the card offers the next episode before the end");
    r.controller.destroy();
});

test("Show Up Next opens the manual panel on the next episode without a countdown far from the end", async () => {
    const r = await autoplayRig(false);
    await playMovie(r, EPISODE);
    const before = last(r.views);
    assert.ok(before.phase === "playing");
    assert.equal(before.episodes, true);
    assert.equal("upNext" in before, false);
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.upNext?.loading, undefined);
    assert.equal(view.upNext?.failed, undefined);
    assert.equal(view.upNext?.status, "Up Next");
    assert.equal(view.upNext?.countdown, undefined);
    assert.equal(view.upNext?.countdownTotal, 100, "opened by hand, the ring would run over Apple's 100-second HUD threshold");
    assert.equal(view.upNext?.next?.contentId, "episode:s1e13");
    assert.equal(view.upNext?.next?.title, "Harbor Lights chapter 1.3");
    r.controller.playNext();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    r.controller.destroy();
});

test("playback ticks do not repeat the Up Next catalog read", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    const path = "/catalog/items/" + encodeURIComponent("episode:s1e13");
    const reads = (): number => r.h.fake.requests.filter(request => request.path.split("?")[0] === path).length;
    r.avplay.tick((view.durationSeconds - 20) * 1000);
    await r.h.clock.advance(0);
    const first = reads();
    assert.equal(first, 1);
    for (let tick = 0; tick < 5; tick++) r.avplay.tick((view.durationSeconds - 19 + tick) * 1000);
    await r.h.clock.advance(0);
    assert.equal(reads(), first);
    r.controller.destroy();
});

test("a seek during Up Next discovery does not leave the manual panel loading", async () => {
    const r = await autoplayRig(false);
    // Discovery starts at the first frame (as Apple's lookup starts once the item loads): hold its watch read after the start's own reads.
    // The Info pane's chapters read also waits for the first frame (silo-apple e7a40904) on the same path, so it is let through first.
    const hold = await playMovieWith(r, EPISODE, () => {
        r.h.fake.hold(`/watch/${encodeURIComponent(EPISODE.contentId)}?file_id=${EPISODE.fileId}`).release();
        return r.h.fake.hold("/watch/" + encodeURIComponent(EPISODE.contentId));
    });
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    const loading = last(r.views);
    assert.ok(loading.phase === "playing" || loading.phase === "paused");
    assert.equal(loading.upNext?.loading, true);
    r.controller.seekToSeconds(40);
    hold.release();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    const done = last(r.views);
    assert.ok(done.phase === "playing" || done.phase === "paused");
    assert.equal(done.upNext?.loading, undefined);
    assert.equal(done.upNext?.next?.contentId, "episode:s1e13");
    assert.notEqual(done.upNext?.status, "Nothing to watch next");
    r.controller.destroy();
});

test("a failed On Deck read is not cached as nothing and a later read recovers", async () => {
    const r = await autoplayRig(false);
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    // Discovery's On Deck read runs from the first frame and fails; opening Up Next reads it again rather than showing an empty list.
    const unavailable = problem(500, "internal_error", "Unavailable");
    await playMovieWith(r, { ...MOVIE, contentId: "movie:m0001", fileId: "42", title: "Movie 0001" }, () => r.h.fake.script("/home/sections?image_size=small", unavailable));
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    const recovered = last(r.views);
    assert.ok(recovered.phase === "playing");
    assert.equal(recovered.upNext?.failed, undefined);
    assert.notEqual(recovered.upNext?.status, "Nothing to watch next");
    // silo-apple 199deab1: the recovered On Deck fills its own row; it is not offered as Up Next.
    assert.equal(recovered.upNext?.next, undefined);
    assert.equal(recovered.upNext?.deck[0]?.contentId, "episode:s1e12");
    assert.equal(recovered.episodes, true, "a film whose manual retry succeeds keeps the button");
    r.controller.destroy();
});

test("an episode whose next-episode lookup fails still shows Up Next as failed", async () => {
    const r = await autoplayRig(false);
    const unavailable = problem(500, "internal_error", "Unavailable");
    // The next-episode lookup reads the series' seasons; its first-frame read and the retry on opening Up Next both fail.
    await playMovieWith(r, EPISODE, () => r.h.fake.script("/catalog/series/series%3As1/seasons?image_size=small", unavailable, unavailable));
    r.controller.showUpNext();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.upNext?.failed, true, "a failed episode lookup keeps today's failure line");
    r.controller.destroy();
});

// The same episode with nothing next is run twice: On Deck answering proves the next-episode lookup succeeded (On Deck fills its own
// row, never the Up Next pick, silo-apple 199deab1), so the second run isolates the failed On Deck read. PlayerViewModel.loadNextUpOnDeckItems
// (silo-apple main 71a3beb9) empties the deck on failure and sets no lookup error, so Up Next reads upNext.noNext (#744).
for (const deck of ["answers", "fails"] as const) test(`an episode with no next episode whose On Deck read ${deck} ${deck === "fails" ? "shows nothing next, as on Apple TV" : "offers On Deck"}`, async () => {
    const r = await autoplayRig(false);
    const unavailable = problem(500, "internal_error", "Unavailable");
    const seasonsPath = "/catalog/series/series%3As1/seasons?image_size=small";
    const episodesPath = "/catalog/series/series%3As1/seasons/1/episodes?image_size=small";
    const seasons = r.catalog.route("GET", seasonsPath, "p-owner")?.body as { items: { season_number: number }[] };
    const episodes = r.catalog.route("GET", episodesPath, "p-owner")?.body as { items: { content_id: string }[] };
    await playMovieWith(r, EPISODE, () => {
        // The series ends at this episode, so the lookup succeeds with nothing next.
        const lastSeason = { ...seasons, items: seasons.items.filter(season => season.season_number === 1) };
        const toHere = { ...episodes, items: episodes.items.slice(0, episodes.items.findIndex(item => item.content_id === EPISODE.contentId) + 1) };
        r.h.fake.script(seasonsPath, { status: 200, body: lastSeason }, { status: 200, body: lastSeason });
        r.h.fake.script(episodesPath, { status: 200, body: toHere }, { status: 200, body: toHere });
        if (deck === "fails") r.h.fake.script("/home/sections?image_size=small", unavailable, unavailable);
    });
    r.controller.showUpNext();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    if (deck === "answers") {
        assert.equal(view.upNext?.failed, undefined, "the next-episode lookup succeeded");
        assert.equal(view.upNext?.next, undefined, "with nothing next, no On Deck item is offered as Up Next");
        assert.ok((view.upNext?.deck.length ?? 0) > 0, "On Deck stays in its own row");
        assert.equal(view.upNext?.episode, true, "the card knows an episode ended, so it says no next episode is available");
    } else {
        assert.equal(view.upNext?.next, undefined, "no next episode");
        assert.equal(view.upNext?.failed, undefined, "a failed On Deck read is not a failed lookup");
        assert.deepEqual(view.upNext?.deck, [], "it reads as an empty deck");
    }
    r.controller.destroy();
});

test("prompt discovery discarded during a local seek retries after the seek settles", async () => {
    const r = await autoplayRig(false);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    const hold = r.h.fake.hold("/watch/" + encodeURIComponent(EPISODE.contentId));
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    r.controller.seekToSeconds(view.durationSeconds - 15);
    hold.release();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.tick((view.durationSeconds - 14) * 1000);
    await r.h.clock.advance(0);
    assert.ok("upNext" in last(r.views));
    r.controller.destroy();
});

test("stale prompt preference failure cannot override the EOF preference read", async () => {
    const r = await autoplayRig(true);
    // Discovery's preference read runs from the first frame: it is held and then refused from there.
    const path = "/settings/values/effective?keys=playback.auto_play_next";
    const hold = await playMovieWith(r, EPISODE, () => { const held = r.h.fake.hold(path); r.h.fake.script(path, problem(400, "invalid_request", "Unavailable")); return held; });
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 25) * 1000);
    await r.h.clock.advance(0);
    const discovery = r.h.fake.hold("/watch/" + encodeURIComponent(EPISODE.contentId));
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    hold.release();
    await r.h.clock.advance(0);
    discovery.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10);
    r.controller.destroy();
});

test("transport recovery retains the Up Next preview rectangle", async () => {
    const r = await autoplayRig(false);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    r.avplay.tick((view.durationSeconds! - 20) * 1000);
    await r.h.clock.advance(0);
    assert.ok("upNext" in last(r.views));
    const preview = r.avplay.displayRects.at(-1);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(r.avplay.urls.length, 2);
    assert.deepEqual(r.avplay.displayRects.at(-1), preview);
    assert.notDeepEqual(preview, [0, 0, 1920, 1080]);
    r.controller.destroy();
});

test("the prompt's next episode stays on the page while the ended video is closed and its successor looked up again", async () => {
    const r = await autoplayRig(false);
    const id = await playMovie(r, EPISODE);
    const playing = last(r.views);
    assert.ok(playing.phase === "playing");
    r.avplay.tick((playing.durationSeconds! - 20) * 1000);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    const prompt = last(r.views);
    assert.ok(prompt.phase === "playing" && prompt.upNext?.next !== undefined);
    const { next, deck } = prompt.upNext;
    const stop = r.h.fake.hold(`/playback/${id}`);
    const before = r.views.length;
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "finalizing");
    stop.release();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    for (const view of r.views.slice(before)) {
        if (view.phase !== "completion") continue;
        assert.equal(view.next?.contentId, next.contentId, `${view.state} keeps the next episode`);
        assert.equal(view.next?.overview, next.overview, `${view.state} keeps its overview`);
        assert.deepEqual(view.deck?.map(item => item.contentId), deck.map(item => item.contentId), `${view.state} keeps On Deck`);
    }
    r.controller.destroy();
});

test("Next episode pressed while the ended session still closes starts it once that lands", async () => {
    const r = await autoplayRig(false);
    const id = await playMovie(r, EPISODE);
    const playing = last(r.views);
    assert.ok(playing.phase === "playing");
    r.avplay.tick((playing.durationSeconds! - 20) * 1000);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    const stop = r.h.fake.hold(`/playback/${id}`);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "finalizing");
    r.controller.playNext();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1, "not before the session ends");
    stop.release();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.deepEqual(bodies(r.h, "/start").map(body => body.file_id), ["42", "43"]);
    r.controller.destroy();
});

test("a manual Play Now pressed during finalizing is not counted as unattended", async () => {
    const r = await autoplayRig(true, undefined, undefined, ["profile", "profile_device"], () => 1);
    r.settings.remainingRows = true;
    const id = await playMovie(r, EPISODE);
    const playing = last(r.views);
    assert.ok(playing.phase === "playing" && playing.durationSeconds !== undefined);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.avplay.tick((playing.durationSeconds - 20) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.ok(upNext(r).countdown !== undefined);
    const stop = r.h.fake.hold(`/playback/${id}`);
    r.avplay.tick((playing.durationSeconds - 0.3) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "finalizing");
    r.controller.playNext();
    stop.release();
    for (let step = 0; step < 8; step++) await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    await finishReplacement(r);
    for (let step = 0; step < 8; step++) await r.h.clock.advance(0);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10, "the manual press resets the Still Watching streak");
    r.controller.destroy();
});

test("a finalizing manual choice overwrites a stale unattended choice", async () => {
    const signalController = new AbortController();
    const sessionState = { canAdvance: false };
    const request: PlayRequest = { contentId: "episode:s1e13", fileId: "43", title: "Next", startSeconds: 0, episode: true };
    const attempt = {
        live: false,
        signal: signalController.signal,
        session: sessionState,
        request,
        hud: { metadata: undefined },
    } as never;
    const view: PlaybackView = { phase: "completion", status: "upNext.headingEnded", state: "finalizing", retryable: false, next: request };
    let startedUnattended: boolean | undefined;
    const player = {
        attempt: () => attempt,
        view: () => view,
        show: () => undefined,
        draw: () => undefined,
        start: (_next: PlayRequest, unattended: boolean) => { startedUnattended = unattended; },
        play: () => undefined,
        holdNext: () => undefined,
        resume: () => undefined,
        close: () => undefined,
        seek: () => undefined,
        leave: () => undefined,
        endSession: async () => { sessionState.canAdvance = true; },
        applyAutoNextRead: () => undefined,
        gated: () => false,
        canPaint: () => true,
        paintRect: () => undefined,
        flushPendingRect: () => undefined,
    } as unknown as UpNextPlayer;
    const session = { authoritySignal: signalController.signal } as never;
    const upNext = new UpNext(player, { session, clock: new ManualClock(), stillWatching: { recordViewerAction: () => undefined, recordAutoAdvance: () => undefined } as never, spoilers: undefined, resolutionCap: undefined });
    const completion = { attempt, abort: new AbortController(), pending: false, autoplays: false, pickingAnother: undefined, advancingShuffle: false };
    const internal = upNext as unknown as { completion: unknown; nextStartUnattended: boolean; finishCompletion(value: unknown): Promise<void> };
    internal.completion = completion;
    internal.nextStartUnattended = true;
    upNext.playNext();
    await internal.finishCompletion(completion);
    assert.equal(startedUnattended, false, "the manual choice must replace a stale automatic flag");
});

test("a film's On Deck and headline stay on the page through the hand-off, with no search for a next episode", async () => {
    const r = await autoplayRig(false);
    r.catalog.households.get("p-owner")!.sections = [{ id: "deck", sectionType: "continue_watching", title: "On Deck", items: ["movie:m0002", "movie:m0003"] }];
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    const route = r.catalog.route.bind(r.catalog);
    r.catalog.route = (...args: Parameters<typeof route>) => {
        const reply = route(...args);
        return reply !== undefined && args[1].split("?")[0] === "/catalog/items/movie%3Am0001" ? { ...reply, body: { ...reply.body as Record<string, unknown>, backdrop_url: "/art/film.jpg" } } : reply;
    };
    await playMovie(r, { ...MOVIE, contentId: "movie:m0001" });
    const playing = last(r.views);
    assert.ok(playing.phase === "playing");
    r.avplay.tick((playing.durationSeconds! - 20) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    const prompt = last(r.views);
    assert.ok(prompt.phase === "playing" && prompt.upNext !== undefined && prompt.upNext.deck.length > 0);
    const deck = prompt.upNext.deck.map(item => item.contentId);
    const before = r.views.length;
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    for (const view of r.views.slice(before)) {
        if (view.phase !== "completion") continue;
        assert.deepEqual([view.status, view.next, view.deck?.map(item => item.contentId)], ["upNext.headingFinished", undefined, deck], view.state);
        assert.notEqual(view.finishedTitle, undefined, view.state);
        assert.equal(view.finishedBackdropUrl, "/art/film.jpg", `${view.state} keeps the film's own art`);
    }
    r.controller.destroy();
});

test("the finished card takes the show's art and logo and keeps an unwatched synopsis hidden once the item's own page answers", async () => {
    const r = await autoplayRig(false, undefined, () => ({ hidesImages: true, hidesOverviews: true }));
    const route = r.catalog.route.bind(r.catalog);
    r.catalog.route = (...args: Parameters<typeof route>) => {
        const reply = route(...args);
        // The server sends an episode the show's art but not its logo, which only the series' own page has.
        const path = args[1].split("?")[0];
        const own = path === `/catalog/items/${encodeURIComponent("episode:s1e13")}` ? { series_backdrop_url: "/art/show.jpg", logo_url: undefined }
            : path === `/catalog/items/${encodeURIComponent(EPISODE.contentId)}` ? { series_backdrop_url: "/art/show.jpg" }
            : path === `/catalog/items/${encodeURIComponent("series:s1")}` ? { logo_url: "/art/show-logo.png" } : undefined;
        return reply !== undefined && own !== undefined ? { ...reply, body: { ...reply.body as Record<string, unknown>, ...own } } : reply;
    };
    await playMovie(r, EPISODE);
    const before = r.views.length;
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).next?.contentId, "episode:s1e13");
    assert.equal(completion(r).next?.seriesBackdropUrl, "/art/show.jpg");
    assert.equal(completion(r).next?.logoUrl, "/art/show-logo.png");
    for (const view of r.views.slice(before)) {
        if (view.phase !== "completion") continue;
        assert.equal(view.next?.overview, undefined, view.state);
        if (view.next !== undefined) assert.equal(view.finishedBackdropUrl, "/art/show.jpg", "the show's art is up before the next episode's page answers");
    }
    r.controller.destroy();
});

test("the Up Next preview sits in the trailing top corner: 88 px from the right in English, from the left in Arabic", async () => {
    registerSourceCatalogs();
    for (const [language, left] of [["en", 1352], ["ar", 88]] as const) {
        setAppLanguage(language);
        try {
            const r = await autoplayRig(false);
            await playMovie(r, EPISODE);
            const view = last(r.views);
            assert.ok(view.phase === "playing");
            r.avplay.tick((view.durationSeconds! - 20) * 1000);
            await r.h.clock.advance(0);
            assert.ok("upNext" in last(r.views));
            assert.deepEqual(r.avplay.displayRects.at(-1), [left, 88, 480, 270], language);
            r.controller.destroy();
        } finally { setAppLanguage("en"); }
    }
});

test("a language that lands while Up Next is showing moves the video preview with the panel", async () => {
    registerSourceCatalogs();
    setAppLanguage("en");
    try {
        const r = await autoplayRig(false);
        await playMovie(r, EPISODE);
        const view = last(r.views);
        assert.ok(view.phase === "playing");
        r.avplay.tick((view.durationSeconds! - 20) * 1000);
        await r.h.clock.advance(0);
        assert.ok("upNext" in last(r.views));
        assert.deepEqual(r.avplay.displayRects.at(-1), [1352, 88, 480, 270]);
        setAppLanguage("ar");
        r.controller.refreshView();
        assert.deepEqual(r.avplay.displayRects.at(-1), [88, 88, 480, 270], "Arabic");
        setAppLanguage("en");
        r.controller.refreshView();
        assert.deepEqual(r.avplay.displayRects.at(-1), [1352, 88, 480, 270], "and back");
        r.controller.destroy();
    } finally { setAppLanguage("en"); }
});

test("optional On Deck reads never delay a playable successor before or after EOF", async () => {
    for (const eof of [false, true]) {
        const r = await autoplayRig(true);
        await playMovie(r, EPISODE);
        const view = last(r.views);
        assert.ok(view.phase === "playing");
        const hold = r.h.fake.hold("/home/sections");
        const metadata = r.h.fake.hold("/catalog/items/" + encodeURIComponent("episode:s1e13"));
        if (eof) r.avplay.listener?.onstreamcompleted();
        else r.avplay.tick((view.durationSeconds! - 20) * 1000);
        await r.h.clock.advance(0);
        if (eof) {
            assert.equal(completion(r).next?.contentId, "episode:s1e13");
            assert.equal(completion(r).countdown, 10);
        } else assert.ok("upNext" in last(r.views));
        hold.release();
        metadata.release();
        await r.h.clock.advance(0);
        r.controller.destroy();
    }
});

test("an empty successor and On Deck leave the pre-end video and progress unchanged", async () => {
    const r = await autoplayRig(false);
    for (const id of ["episode:s1e13", "episode:s1e21", "episode:s1e22", "episode:s1e23"]) r.catalog.removed.add(id);
    for (const household of r.catalog.households.values()) household.sections = [];
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    r.avplay.tick((view.durationSeconds! - 20) * 1000);
    await r.h.clock.advance(10000);
    assert.equal("upNext" in last(r.views), false);
    assert.equal(only(bodies(r.h, "/progress")).position, view.durationSeconds! - 20);
    const requests = r.h.fake.requests.length;
    for (let second = 19; second > 10; second--) r.avplay.tick((view.durationSeconds! - second) * 1000);
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.length, requests, "empty discovery is not repeated on clock updates");
    assert.deepEqual(r.avplay.displayRects.at(-1), [0, 0, 1920, 1080]);
    r.controller.destroy();
});

test("Play Now outside the prompt window stops at the current position", async () => {
    const r = await autoplayRig(false);
    const id = await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined && view.durationSeconds > 120);
    r.avplay.tick(60000);
    await r.h.clock.advance(0);
    assert.equal("upNext" in last(r.views), false);
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    const shown = last(r.views);
    assert.ok(shown.phase === "playing");
    assert.equal(shown.upNext?.next?.contentId, "episode:s1e13");
    const stop = r.h.fake.hold(`/playback/${id}`);
    r.controller.playNext();
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, `/playback/${id}`)).position, 60);
    stop.release();
    r.controller.destroy();
});

test("a deck answer during a seek out of Up Next restores the full video", async () => {
    const r = await autoplayRig(false);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    const hold = r.h.fake.hold("/home/sections");
    r.avplay.tick((view.durationSeconds - 20) * 1000);
    await r.h.clock.advance(0);
    assert.ok("upNext" in last(r.views));
    assert.notDeepEqual(r.avplay.displayRects.at(-1), [0, 0, 1920, 1080]);
    r.controller.seekToSeconds(60);
    hold.release();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal("upNext" in last(r.views), false);
    assert.deepEqual(r.avplay.displayRects.at(-1), [0, 0, 1920, 1080]);
    r.controller.destroy();
});

test("Up Next hides an unwatched episode synopsis when the profile asks and keeps a started one", async () => {
    const spoilers = (): EpisodeSpoilerSettings => ({ hidesImages: false, hidesOverviews: true });
    const hidden = await autoplayRig(false, undefined, spoilers);
    await playMovie(hidden, EPISODE);
    hidden.controller.showUpNext();
    await hidden.h.clock.advance(0);
    const concealed = last(hidden.views);
    assert.ok(concealed.phase === "playing");
    assert.equal(concealed.upNext?.next?.contentId, "episode:s1e13");
    assert.equal(concealed.upNext?.next?.overview, undefined);
    hidden.controller.destroy();

    const shown = await autoplayRig(false, undefined, spoilers);
    shown.catalog.progress.set("episode:s1e13", 30);
    await playMovie(shown, EPISODE);
    shown.controller.showUpNext();
    await shown.h.clock.advance(0);
    const visible = last(shown.views);
    assert.ok(visible.phase === "playing");
    assert.match(visible.upNext?.next?.overview ?? "", /synthetic episode/);
    shown.controller.destroy();
});

// The S95C captures (#721 reviews): S1E25 to S2E1 showed no still, then the series backdrop, behind the card, though the season 2 row had a still.
// Apple's backgroundArtwork (PlayerView.swift) takes the episode still first and the backdrop only when there is none.
for (const itemStill of ["still", "none", "series"] as const) {
    test(`a next episode from the next season keeps its season row's still behind the card (catalog item with ${itemStill === "still" ? "a still" : itemStill === "none" ? "no backdrop" : "the series backdrop"}) (#697)`, async () => {
        const r = await rig("p-owner");
        const catalog = new FakeCatalog();
        catalog.episodeStills = true;
        catalog.itemStill = itemStill;
        catalog.fileIds.set("episode:s1e13", "43");
        catalog.fileIds.set("episode:s1e21", "44");
        r.h.fake.catalog = catalog;
        r.server.items.set("episode:s1e13", ["43"]);
        r.server.items.set("episode:s1e21", ["44"]);
        await playMovie(r, { contentId: "episode:s1e13", fileId: "43", title: "Harbor Lights chapter 1.3", startSeconds: 0, episode: true, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 3 });
        r.controller.showUpNext();
        await r.h.clock.advance(0);
        await r.h.clock.advance(0);
        const view = last(r.views);
        assert.ok(view.phase === "playing");
        assert.equal(view.upNext?.next?.contentId, "episode:s1e21", "the next episode is season 2's first");
        assert.equal(view.upNext?.next?.backdropUrl, `/art/${encodeURIComponent("episode:s1e21")}-still.svg`, "its still is the season row's");
        assert.equal(view.upNext?.next?.backdropIsEpisodeStill, true, "and the still keeps its episode-still flag, so the spoiler setting still applies");
        r.controller.destroy();
    });
}

// #731: with no still from the season row (none sent, or an empty still_url), the card falls back to the item's backdrop, here the series
// backdrop, and keeps its "not an episode still" flag. episodeSpoilers.ts treats an empty URL as none (present()).
for (const rowStill of ["none", "empty"] as const) {
    test(`a next episode with ${rowStill === "none" ? "no season-row still" : "an empty season-row still"} shows the item's series backdrop behind the card (#731)`, async () => {
        const r = await rig("p-owner");
        const catalog = new FakeCatalog();
        catalog.episodeStills = true;
        catalog.itemStill = "series";
        catalog.rowStill = rowStill;
        catalog.fileIds.set("episode:s1e13", "43");
        catalog.fileIds.set("episode:s1e21", "44");
        r.h.fake.catalog = catalog;
        r.server.items.set("episode:s1e13", ["43"]);
        r.server.items.set("episode:s1e21", ["44"]);
        await playMovie(r, { contentId: "episode:s1e13", fileId: "43", title: "Harbor Lights chapter 1.3", startSeconds: 0, episode: true, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 3 });
        r.controller.showUpNext();
        await r.h.clock.advance(0);
        await r.h.clock.advance(0);
        const view = last(r.views);
        assert.ok(view.phase === "playing");
        assert.equal(view.upNext?.next?.contentId, "episode:s1e21");
        assert.equal(view.upNext?.next?.backdropUrl, `/art/${encodeURIComponent("series:s1")}-backdrop.svg`, "the item's series backdrop");
        assert.equal(view.upNext?.next?.backdropIsEpisodeStill, false, "flagged as not an episode still");
        r.controller.destroy();
    });
}

// #743 review (Kody): an item whose backdrop_url is empty is no backdrop either, even flagged as a still; with no row still the card has none.
test("an empty catalog-item backdrop does not replace a missing season-row still (#731)", async () => {
    const r = await rig("p-owner");
    const catalog = new FakeCatalog();
    catalog.episodeStills = true;
    catalog.itemStill = "empty";
    catalog.rowStill = "none";
    catalog.fileIds.set("episode:s1e13", "43");
    catalog.fileIds.set("episode:s1e21", "44");
    r.h.fake.catalog = catalog;
    r.server.items.set("episode:s1e13", ["43"]);
    r.server.items.set("episode:s1e21", ["44"]);
    await playMovie(r, { contentId: "episode:s1e13", fileId: "43", title: "Harbor Lights chapter 1.3", startSeconds: 0, episode: true, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 3 });
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.upNext?.next?.contentId, "episode:s1e21");
    assert.equal(view.upNext?.next?.backdropUrl, undefined, "no backdrop, rather than an empty one");
    r.controller.destroy();
});

test("On Deck blurs an unwatched episode still and leaves series art and a started episode sharp", async () => {
    const spoilers = (): EpisodeSpoilerSettings => ({ hidesImages: true, hidesOverviews: false });
    const hidden = await autoplayRig(false, undefined, spoilers);
    hidden.catalog.episodeStills = true;
    const home = hidden.catalog.households.get("p-owner");
    const row = home?.sections.find(section => section.id === "continue_watching");
    assert.ok(row);
    row.items.unshift("episode:s2e11");
    await playMovie(hidden, EPISODE);
    hidden.controller.showUpNext();
    await hidden.h.clock.advance(0);
    const concealed = last(hidden.views);
    assert.ok(concealed.phase === "playing");
    const still = concealed.upNext?.deck.find(item => item.contentId === "episode:s2e11");
    assert.ok(still);
    assert.equal(still.hideBackdrop, true);
    assert.equal(still.backdropIsEpisodeStill, true);
    hidden.controller.destroy();

    const sharp = await autoplayRig(false, undefined, spoilers);
    const existing = sharp.catalog.titles.get("episode:s2e11");
    assert.ok(existing);
    sharp.catalog.add({ ...existing, backdrop: "/art/series.svg", backdropStill: false });
    const sharpHome = sharp.catalog.households.get("p-owner");
    sharpHome?.sections.find(section => section.id === "continue_watching")?.items.unshift("episode:s2e11");
    await playMovie(sharp, EPISODE);
    sharp.controller.showUpNext();
    await sharp.h.clock.advance(0);
    const clear = last(sharp.views);
    assert.ok(clear.phase === "playing");
    const art = clear.upNext?.deck.find(item => item.contentId === "episode:s2e11");
    assert.equal(art?.backdropIsEpisodeStill, false);
    assert.equal(art?.hideBackdrop, undefined);
    sharp.controller.destroy();

    const started = await autoplayRig(false, undefined, spoilers);
    started.catalog.episodeStills = true;
    started.catalog.progress.set("episode:s2e11", 30);
    started.catalog.households.get("p-owner")?.sections.find(section => section.id === "continue_watching")?.items.unshift("episode:s2e11");
    await playMovie(started, EPISODE);
    started.controller.showUpNext();
    await started.h.clock.advance(0);
    const playing = last(started.views);
    assert.ok(playing.phase === "playing");
    assert.equal(playing.upNext?.deck.find(item => item.contentId === "episode:s2e11")?.hideBackdrop, undefined);
    started.controller.destroy();
});

test("Play Now before EOF waits for progress and final stop at duration", async () => {
    const r = await autoplayRig(true);
    const id = await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    r.avplay.tick((view.durationSeconds! - 20) * 1000);
    await r.h.clock.advance(0);
    const stop = r.h.fake.hold(`/playback/${id}`);
    r.controller.playNext();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1);
    assert.equal(only(bodies(r.h, `/playback/${id}`)).position, view.durationSeconds);
    stop.release();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    r.controller.destroy();
});

test("pre-end progress keeps ten-second cadence and Back after EOF replays the last ten seconds", async () => {
    const r = await autoplayRig(false);
    const id = await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    r.avplay.tick((view.durationSeconds! - 20) * 1000);
    await r.h.clock.advance(9999);
    assert.equal(bodies(r.h, "/progress").length, 0);
    await r.h.clock.advance(1);
    assert.equal(only(bodies(r.h, "/progress")).position, view.durationSeconds);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, `/playback/${id}`)).position, view.durationSeconds);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start")[1]?.start_position, view.durationSeconds! - 10);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, EPISODE.fileId);
    r.controller.destroy();
});

test("Keep Watching after a lost EOF STOP answer replays the last ten seconds of the same file", async () => {
    const r = await autoplayRig(false);
    const id = await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    r.h.fake.dropNextAnswer(`/playback/${id}`);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "the end card does not just go Back");
    assert.equal(bodies(r.h, "/start")[1]?.start_position, view.durationSeconds! - 10);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, EPISODE.fileId);
    r.controller.destroy();
});

// silo-apple fc86b201: PlayerViewModel.nextUpOffersKeepWatching and keepWatchingCurrentEpisode.
test("a stream that ends early offers Keep Watching on the finished card, which resumes where it stopped (#1021)", async () => {
    const r = await autoplayRig(false);
    await playMovie(r, EPISODE);
    r.avplay.tick(600000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    assert.equal(completion(r).offersKeepWatching, true);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    assert.equal(bodies(r.h, "/start")[1]?.start_position, 600);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, EPISODE.fileId);
    r.controller.destroy();
});

test("a Watch Party request without room sync reaches the early end card without a connection warning (#1360)", async () => {
    const r = await autoplayRig(false);
    await playMovie(r, { ...EPISODE, watchParty: true });
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.nextButton, undefined);
    r.avplay.tick(600000);
    r.avplay.listener?.onstreamcompleted();
    assert.equal(completion(r).showConnectionLost, undefined);
    await r.h.clock.advance(0);
    assert.equal(completion(r).offersKeepWatching, true);
    assert.equal(completion(r).showConnectionLost, undefined);
    r.controller.destroy();
});

test("a stream that ends at its natural end offers no Keep Watching, and Back still replays the last ten seconds (#1021)", async () => {
    for (const short of [7, 90]) {
        const r = await autoplayRig(false);
        await playMovie(r, EPISODE);
        const view = last(r.views);
        assert.ok(view.phase === "playing" && view.durationSeconds === 7200);
        r.avplay.tick((7200 - short) * 1000);
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        assert.equal(completion(r).state, "ready");
        assert.equal(completion(r).offersKeepWatching, undefined, `${short}: inside the natural end`);
        r.controller.keepWatching();
        await r.h.clock.advance(0);
        assert.equal(bodies(r.h, "/start")[1]?.start_position, 7190, `${short}: Back replays the last ten seconds`);
        r.controller.destroy();
    }
});

test("with no known duration an early end offers no Keep Watching and Back starts where it did before (#1021)", async () => {
    const r = await autoplayRig(false);
    r.server.next.push({ durationSeconds: null });
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds === undefined, "the plan carries no duration");
    r.avplay.tick(600000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).offersKeepWatching, undefined);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start")[1]?.start_position, 590, "ten seconds before the last reported position, as before");
    r.controller.destroy();
});

test("Keep Watching after an early end stops the running countdown, so the next episode never starts (#1021)", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    r.avplay.tick(600000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).offersKeepWatching, true);
    assert.notEqual(completion(r).countdown, undefined, "the countdown is running");
    r.controller.keepWatching();
    await r.h.clock.advance(15000);
    assert.deepEqual(bodies(r.h, "/start").map(body => [body.file_id, body.start_position]), [[EPISODE.fileId, 0], [EPISODE.fileId, 600]]);
    r.controller.destroy();
});

test("a refused STOP after an early end offers no Keep Watching, and Back leaves (#1021)", async () => {
    const r = await autoplayRig(false);
    const id = await playMovie(r, EPISODE);
    r.h.fake.script(`/playback/${id}`, problem(403, "forbidden", "Forbidden"));
    r.avplay.tick(600000);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "failed");
    assert.equal(completion(r).offersKeepWatching, undefined);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1);
    assert.deepEqual(r.exits, ["back"]);
    r.controller.destroy();
});

test("an early end reached through a refused quality change offers Keep Watching and resumes where it stopped (#1021)", async () => {
    const r = await autoplayRig(false);
    r.server.next.push({ availableQualities: [{ label: "1080p-medium", height: 1080, bitrate_kbps: 6000, preserves_source: false }] });
    const id = await playMovie(r, EPISODE);
    const response = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push({ terminal: "adaptation_unavailable" });
    r.controller.selectQuality("1080p-medium");
    await r.h.clock.advance(0);
    r.avplay.tick(600000);
    r.avplay.listener?.onstreamcompleted();
    assert.equal(bodies(r.h, `/playback/${id}`).length, 0, "completion waits for the change");
    response.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    assert.equal(completion(r).offersKeepWatching, true);
    r.controller.keepWatching();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start")[1]?.start_position, 600);
    r.controller.destroy();
});

test("movies retain up to twelve distinct On Deck cards and never autoplay another title", async () => {
    const r = await autoplayRig(true);
    const household = [...r.catalog.households.values()][0]!;
    household.sections = [{ id: "deck", sectionType: "continue_watching", title: "On Deck", items: Array.from({ length: 15 }, (_, index) => `movie:m${String(index + 1).padStart(4, "0")}`) }];
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    await playMovie(r, { ...MOVIE, contentId: "movie:m0001" });
    const playing = last(r.views);
    assert.ok(playing.phase === "playing" && playing.durationSeconds !== undefined);
    // The movie runs to its end, so the card may say it finished (a stream that drops short of the end does not).
    r.avplay.tick(playing.durationSeconds * 1000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(15000);
    const done = completion(r);
    // silo-apple 199deab1: after a movie the card says it finished; On Deck stays in its own row.
    assert.equal(done.status, "upNext.headingFinished");
    assert.equal(done.finishedTitle, MOVIE.title);
    assert.equal(done.episode, undefined);
    assert.equal(done.next, undefined);
    assert.equal(done.deck?.length, 12);
    assert.equal(done.deck?.[0]?.contentId, "movie:m0002");
    assert.equal(done.countdown, undefined);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

test("older settings manifests keep playback available when optional autoplay discovery fails", async () => {
    const r = await episodeRig();
    const settings = new FakeSettings(r.h.fake);
    settings.revision = 8;
    r.h.fake.script("/settings/contract", problem(400, "validation_failed", "Contract unavailable"));
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(15000);
    assert.equal(completion(r).countdown, undefined);
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

test("autoplay waits for confirmed stop and authorized successor, then starts exactly once", async () => {
    const r = await autoplayRig(true);
    const id = await playMovie(r, EPISODE);
    const stop = r.h.fake.hold(`/playback/${id}`);
    const listener = r.avplay.listener;
    r.avplay.tick(5399000);
    listener?.onstreamcompleted();
    await r.h.clock.advance(2000);
    assert.equal(completion(r).countdown, undefined);
    assert.equal(bodies(r.h, "/start").length, 1);
    stop.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).countdown, 10);
    await r.h.clock.advance(9000);
    assert.equal(completion(r).countdown, 1);
    assert.equal(bodies(r.h, "/start").length, 1);
    await r.h.clock.advance(1000);
    listener?.onstreamcompleted();
    r.controller.playNext();
    assert.equal(bodies(r.h, "/start").length, 2);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, "43");
    r.controller.destroy();
});

test("autoplay cancellation, disabled preference, suspension and authority changes prevent timed starts", async () => {
    for (const action of ["cancel", "disabled", "suspend", "authority", "back", "destroy"] as const) {
        const r = await autoplayRig(action !== "disabled");
        await playMovie(r, EPISODE);
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        if (action === "cancel") r.controller.cancelAutoplay();
        if (action === "suspend") r.controller.suspend();
        if (action === "authority") r.h.core.profiles.clear();
        if (action === "back") r.controller.back();
        if (action === "destroy") r.controller.destroy();
        await r.h.clock.advance(15000);
        assert.equal(bodies(r.h, "/start").length, 1, action);
        if (action === "cancel" || action === "disabled") {
            assert.equal(completion(r).countdown, undefined);
            r.controller.playNext();
            await r.h.clock.advance(0);
            assert.equal(bodies(r.h, "/start").length, 2, "manual continuation remains available");
        }
        r.controller.destroy();
    }
});

// PlayerNextUpFinishedTests.testFinaleNamesTheSeriesAndOnDeckStaysInItsRow (silo-apple 199deab1).
test("an exhausted series says the viewer finished it, keeps On Deck in its row and does not count down into it", async () => {
    const r = await autoplayRig(true);
    for (const id of ["episode:s1e13", "episode:s1e21", "episode:s1e22", "episode:s1e23"]) r.catalog.removed.add(id);
    r.catalog.progress.set("movie:m0001", 600);
    r.catalog.playbackWatched.add("movie:m0001");
    await playMovie(r, { ...EPISODE, seriesTitle: "Harbor Lights" });
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(15000);
    const done = completion(r);
    assert.equal(done.status, "upNext.headingFinished");
    assert.equal(done.finishedTitle, "Harbor Lights", "a finale names its series");
    assert.equal(done.episode, true);
    assert.equal(done.next, undefined, "On Deck is never offered as Up Next");
    const card = done.deck?.[0];
    assert.equal(card?.contentId, "movie:m0001");
    assert.equal(card?.fileId, "f-movie:m0001");
    assert.equal(card?.episode, undefined);
    assert.equal(card?.startSeconds, 600);
    assert.equal(done.countdown, undefined);
    assert.equal(bodies(r.h, "/start").length, 1, "On Deck waits for a choice");
    r.controller.playNext();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1, "Play Next Up has nothing to play");
    r.controller.playNext(card);
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, "f-movie:m0001");
    r.controller.destroy();
});

test("autoplay stops at the series end and never starts after failed resolution", async () => {
    for (const mode of ["end", "failure"] as const) {
        const r = await autoplayRig(true);
        if (mode === "end") for (const id of ["episode:s1e13", "episode:s1e21", "episode:s1e22", "episode:s1e23"]) r.catalog.removed.add(id);
        await playMovie(r, EPISODE);
        if (mode === "failure") r.catalog.removed.add(EPISODE.contentId);
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(15000);
        if (mode === "end") {
            // The series end leaves `next` undefined; On Deck stays in its own row and does not start (silo-apple 199deab1).
            assert.equal(completion(r).next, undefined);
            assert.equal(completion(r).deck?.[0]?.contentId, "movie:m0001");
            assert.equal(completion(r).status, "upNext.headingFinished");
        } else {
            assert.equal(completion(r).next, undefined);
        }
        assert.equal(completion(r).countdown, undefined);
        assert.equal(completion(r).state, mode === "end" ? "ready" : "failed");
        assert.equal(bodies(r.h, "/start").length, 1);
        r.controller.destroy();
    }
});

test("episode EOF orders held progress, final STOP, fresh watch and exactly one manual successor START", async () => {
    const r = await episodeRig();
    const id = await playMovie(r, EPISODE);
    const listener = r.avplay.listener;
    const progress = r.h.fake.hold(`/playback/${id}/progress`);
    r.avplay.tick(5000000);
    await r.h.clock.advance(10000);
    const stop = r.h.fake.hold(`/playback/${id}`);
    const watch = r.h.fake.hold(`/watch/${encodeURIComponent(EPISODE.contentId)}`);
    r.avplay.tick(5399000);
    const watchBefore = watchReads(r); // the next-episode lookup now runs from the start, as on Apple TV
    listener?.onstreamcompleted();
    listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    r.controller.playNext();
    assert.equal(completion(r).state, "finalizing");
    // PlayerView.statusLabel: an ended episode still working out what follows reads Playing Next, as Apple's loading card does.
    assert.equal(completion(r).status, "upNext.headingEnded");
    assert.equal(completion(r).shuffle, undefined);
    assert.equal(bodies(r.h, "/start").length, 1);
    assert.equal(watchReads(r) - watchBefore, 0, "no fresh watch read before the final STOP is confirmed");
    progress.release();
    await r.h.clock.advance(0);
    const body = only(bodies(r.h, `/playback/${id}`));
    assert.equal(body.sequence, 2);
    assert.equal(body.position, 5399);
    assert.equal(body.is_paused, false);
    assert.equal(body.installation_id, r.server.installationId);
    stop.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "resolving");
    assert.equal(completion(r).status, "upNext.headingEnded");
    r.controller.playNext();
    assert.equal(bodies(r.h, "/start").length, 1);
    watch.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    assert.equal(r.catalog.playbackWatched.has(EPISODE.contentId), true, "the fake STOP must update subsequent watch reads");
    r.controller.playNext();
    r.controller.playNext();
    listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    const starts = bodies(r.h, "/start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1]?.file_id, "43");
    assert.equal(starts[1]?.start_position, 0);
    assert.notEqual(starts[0]?.playback_attempt_id, starts[1]?.playback_attempt_id);
    assert.equal(starts[1]?.selected_tracks, undefined);
    assert.equal(r.h.fake.requests.filter(q => q.method === "DELETE").length, 1);
    assert.deepEqual(r.exits, []);
    r.controller.destroy();
    await r.h.clock.advance(0);
});

test("a lost EOF STOP answer lets the advance go on and resends the identical body and identity in the background", async () => {
    const r = await episodeRig();
    const id = await playMovie(r, EPISODE);
    r.h.fake.dropNextAnswer(`/playback/${id}`);
    r.avplay.tick(5399000);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready", "the advance does not wait for the lost STOP");
    assert.equal(bodies(r.h, `/playback/${id}`).length, 1, "the resend waits its first retry delay");
    await r.h.clock.advance(1000);
    const stops = bodies(r.h, `/playback/${id}`);
    assert.equal(stops.length, 2);
    assert.deepEqual(stops[0], stops[1]);
    assert.equal(stops[0]?.sequence, 1);
    assert.equal(stops[0]?.position, 5399);
    assert.equal(r.server.session(id).receipt?.stop_id, stops[0]?.stop_id, "the old session still ends, with the same STOP");
    r.controller.destroy();
});

test("a STOP that times out at EOF does not keep the known next episode from starting, as on Apple TV", async () => {
    // PlaybackSessionBridge.stopSession (silo-apple main 71a3beb9): a failed DELETE is logged and the next load goes on; the server
    // times the old session out. On 20 Nov the S95C instead waited out three 15 s STOP timeouts and showed the failure card (#709).
    const r = await autoplayRig(true);
    const id = await playMovie(r, EPISODE);
    r.h.fake.hold(`/playback/${id}`);
    r.avplay.tick(5399000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "finalizing");
    await r.h.clock.advance(15000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready", "one timed-out STOP, and the next episode is offered, not the failure card");
    assert.equal(completion(r).next?.contentId, "episode:s1e13");
    for (let step = 0; step < 20 && bodies(r.h, "/start").length < 2; step++) await r.h.clock.advance(1000);
    assert.equal(bodies(r.h, "/start").length, 2, "the countdown starts the next episode");
    const stops = bodies(r.h, `/playback/${id}`);
    assert.ok(stops.length >= 2 && stops.every(stop => JSON.stringify(stop) === JSON.stringify(stops[0])), "the identical STOP kept trying in the background, so the old session still ends");
    assert.equal(r.server.session(id).receipt?.stop_id, stops[0]?.stop_id, "and it did end");
    r.controller.destroy();
});

test("refusals at EOF STOP still end the advance: no successor starts without the session's authority", async () => {
    // A 401 refreshes the token and sends the STOP again, so it is not a refusal here; an expired session is its own test below.
    for (const refusal of [problem(403, "forbidden", "Forbidden"), problem(410, "gone", "Gone")]) {
        const r = await autoplayRig(true);
        const id = await playMovie(r, EPISODE);
        r.h.fake.script(`/playback/${id}`, refusal);
        r.avplay.tick(5399000);
        r.avplay.listener?.onstreamcompleted();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(completion(r).state, "failed", `${refusal.status}: the card says the session could not end`);
        assert.equal(completion(r).failure, "session");
        await r.h.clock.advance(30000);
        assert.equal(bodies(r.h, "/start").length, 1, `${refusal.status}: nothing new starts`);
        r.controller.destroy();
    }
});

test("an EOF STOP refused with 503 lets the advance go on, and the background resend keeps the same body and honors Retry-After", async () => {
    const r = await episodeRig();
    const id = await playMovie(r, EPISODE);
    r.h.fake.script(`/playback/${id}`, { status: 503, headers: { "Retry-After": "4" }, body: {} });
    r.avplay.tick(111250);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready", "a STOP that may clear later does not end the advance");
    assert.equal(completion(r).failure, undefined);
    await r.h.clock.advance(3999);
    assert.equal(bodies(r.h, `/playback/${id}`).length, 1, "Retry-After holds the resend back");
    await r.h.clock.advance(1);
    const stops = bodies(r.h, `/playback/${id}`);
    assert.equal(stops.length, 2);
    assert.ok(stops.every(stop => JSON.stringify(stop) === JSON.stringify(stops[0])));
    assert.equal(stops[0]?.position, 111.25);
    assert.equal(r.server.session(id).receipt?.stop_id, stops[0]?.stop_id);
    r.controller.destroy();
});

test("Retry after a failed lookup sends no STOP of its own while the background resend runs, and a missing title stays retryable", async () => {
    const warnings = mock.method(console, "warn", () => undefined);
    try {
        const r = await episodeRig();
        const id = await playMovie(r, EPISODE);
        r.h.fake.dropNextAnswer(`/playback/${id}`);
        r.catalog.removed.add(EPISODE.contentId);
        r.avplay.listener?.onstreamcompleted();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(completion(r).state, "failed");
        assert.equal(completion(r).failure, undefined, "the lookup failed, not the session");
        assert.equal(completion(r).retryable, true, "a 404 lookup is not a missing session while the STOP is still being resent");
        r.catalog.removed.delete(EPISODE.contentId);
        r.controller.retryCompletion();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(completion(r).state, "ready");
        await r.h.clock.advance(10000);
        assert.equal(bodies(r.h, `/playback/${id}`).length, 2, "the first STOP and one background resend; Retry adds none");
        assert.equal(r.server.session(id).receipt?.stop_id, bodies(r.h, `/playback/${id}`)[0]?.stop_id);
    } finally { warnings.mock.restore(); }
});

test("an EOF STOP that keeps failing is sent three times in all, as before, and the last failure is logged", async () => {
    const warnings = mock.method(console, "warn", () => undefined);
    try {
        const r = await episodeRig();
        const id = await playMovie(r, EPISODE);
        const unavailable = { status: 503, body: {} };
        r.h.fake.script(`/playback/${id}`, unavailable, unavailable, unavailable, unavailable);
        r.avplay.listener?.onstreamcompleted();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(completion(r).state, "ready");
        await r.h.clock.advance(1000);
        assert.equal(bodies(r.h, `/playback/${id}`).length, 2);
        await r.h.clock.advance(2000);
        assert.equal(bodies(r.h, `/playback/${id}`).length, 3);
        await r.h.clock.advance(30000);
        assert.equal(bodies(r.h, `/playback/${id}`).length, 3, "no fourth STOP");
        assert.equal(warnings.mock.callCount(), 1, "the failed background STOP is logged once, as PlaybackSessionBridge does");
        r.controller.destroy();
    } finally { warnings.mock.restore(); }
});

test("authority loss while the background STOP resend waits sends no old-scope resend", async () => {
    for (const action of ["profile", "account"]) {
        const r = await episodeRig();
        const id = await playMovie(r, EPISODE);
        r.h.fake.dropNextAnswer(`/playback/${id}`);
        r.avplay.listener?.onstreamcompleted();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
        if (action === "profile") r.h.core.profiles.clear();
        else await r.h.core.session.logout();
        await r.h.clock.advance(10000);
        assert.equal(bodies(r.h, `/playback/${id}`).length, 1, `${action}: the resend never goes out`);
        assert.equal(bodies(r.h, "/start").length, 1, `${action}: nothing new starts`);
        r.controller.destroy();
    }
});

test("a background STOP resend refused with 403 before the next episode starts shows the failure card and cancels autoplay", async () => {
    const warnings = mock.method(console, "warn", () => undefined);
    try {
        const r = await autoplayRig(true);
        const id = await playMovie(r, EPISODE);
        r.h.fake.script(`/playback/${id}`, { status: 503, body: {} }, problem(403, "forbidden", "Forbidden"));
        // The next-episode lookup is still out when the resend is refused; its answer, a good one, lands afterwards.
        const watch = "/watch/" + encodeURIComponent(EPISODE.contentId);
        const lookup = r.h.fake.hold(watch, true);
        const watchReads = (): number => r.h.fake.requests.filter(request => request.path === watch).length;
        const before = watchReads();
        r.avplay.listener?.onstreamcompleted();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
        assert.notEqual(completion(r).state, "failed", "the advance goes on after the 503");
        assert.equal(watchReads(), before + 1, "the lookup started after the 503");
        assert.equal(r.h.fake.heldReplies, 1, "and its answer is held while the resend waits");
        await r.h.clock.advance(1000);
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(bodies(r.h, `/playback/${id}`).length, 2);
        assert.equal(completion(r).state, "failed", "the refused resend ends the advance");
        lookup.release();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(completion(r).state, "failed", "the late lookup answer does not offer the next episode");
        assert.equal(completion(r).failure, "session");
        assert.equal(completion(r).retryable, false);
        assert.equal(completion(r).next, undefined);
        await r.h.clock.advance(30000);
        assert.equal(bodies(r.h, "/start").length, 1, "autoplay never starts the next episode");
        r.controller.destroy();
    } finally { warnings.mock.restore(); }
});

test("Back on the end card after a refused STOP resend leaves without replaying the episode, as after a refused first STOP", async () => {
    // The card's Back button and the remote's Back key both call keepWatching (playerScreen.ts).
    for (const refusal of [problem(403, "forbidden", "Forbidden"), problem(410, "gone", "Gone")]) {
        const warnings = mock.method(console, "warn", () => undefined);
        try {
            const r = await autoplayRig(true);
            const id = await playMovie(r, EPISODE);
            r.h.fake.script(`/playback/${id}`, { status: 503, body: {} }, refusal);
            r.avplay.listener?.onstreamcompleted();
            for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
            await r.h.clock.advance(1000);
            for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
            assert.equal(completion(r).state, "failed", `${refusal.status}: the failure card shows`);
            r.controller.keepWatching();
            for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
            assert.equal(bodies(r.h, "/start").length, 1, `${refusal.status}: Back starts no replay on the refused session`);
            assert.deepEqual(r.exits, ["back"], `${refusal.status}: Back leaves the player`);
            r.controller.destroy();
        } finally { warnings.mock.restore(); }
    }
});

test("a background STOP resend answered 404 after a 503 still lets the next episode start, as the first STOP likely landed", async () => {
    const warnings = mock.method(console, "warn", () => undefined);
    try {
        const r = await autoplayRig(true);
        const id = await playMovie(r, EPISODE);
        r.h.fake.script(`/playback/${id}`, { status: 503, body: {} }, problem(404, "not_found", "Not found"));
        r.avplay.tick(5399000);
        r.avplay.listener?.onstreamcompleted();
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        await r.h.clock.advance(1000);
        for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
        assert.equal(bodies(r.h, `/playback/${id}`).length, 2);
        assert.equal(completion(r).state, "ready");
        for (let step = 0; step < 20 && bodies(r.h, "/start").length < 2; step++) await r.h.clock.advance(1000);
        assert.equal(bodies(r.h, "/start").length, 2, "the countdown starts the next episode");
        assert.equal(warnings.mock.callCount(), 1, "the 404 is logged");
        r.controller.destroy();
    } finally { warnings.mock.restore(); }
});

test("Back, background, teardown and profile loss cancel EOF resolution despite late answers", async () => {
    for (const action of ["back", "background", "destroy", "profile"] as const) {
        const r = await episodeRig();
        await playMovie(r, EPISODE);
        const hold = r.h.fake.hold(`/watch/${encodeURIComponent(EPISODE.contentId)}`, true);
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        assert.equal(completion(r).state, "resolving");
        if (action === "profile") r.h.core.profiles.clear();
        else r.controller[action]();
        const count = r.views.length;
        hold.release();
        await r.h.clock.advance(0);
        r.controller.playNext();
        assert.equal(bodies(r.h, "/start").length, 1, action);
        assert.equal(r.views.length, count, action);
        if (action === "profile") assert.deepEqual(r.exits, ["end:authority_changed"]);
        r.controller.destroy();
    }
});

test("Back during held EOF STOP never resurrects continuation but still retires the old session", async () => {
    const r = await episodeRig();
    const id = await playMovie(r, EPISODE);
    const hold = r.h.fake.hold(`/playback/${id}`, true);
    const listener = r.avplay.listener;
    const watchBefore = watchReads(r); // the next-episode lookup now runs from the start, as on Apple TV
    listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    r.controller.back();
    hold.release();
    listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["back"]);
    assert.equal(watchReads(r), watchBefore, "the end of playback looks up no successor");
    assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
    assert.ok(r.server.session(id).receipt !== undefined);
    r.controller.destroy();
});

test("fresh unchanged played:false is authoritative and still permits a neutral next offer", async () => {
    const r = await episodeRig();
    r.catalog.persistStops = false;
    await playMovie(r, EPISODE);
    r.avplay.tick(5399000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    // Old completion title was "Playback ended". A series successor reads Playing Next.
    assert.equal(completion(r).status, "upNext.headingEnded");
    assert.equal(r.catalog.playbackWatched.has(EPISODE.contentId), false);
    assert.equal(r.catalog.progress.has(EPISODE.contentId), false);
    r.controller.destroy();
});

test("the next episode waits for a pending Resolution cap read and starts the file that fits it", async () => {
    let quality: string | undefined;
    let landed: () => void = () => undefined;
    const pending = new Promise<void>(resolve => { landed = resolve; });
    const r = await episodeRig(undefined, { get quality() { return quality; }, ready: () => pending });
    r.catalog.episodeFiles.set("episode:s1e13", [{ file_id: "43", resolution: "2160p" }, { file_id: "44", resolution: "1080p" }]);
    r.catalog.watchOverrides.set("episode:s1e13", { versions: [{ file_id: "43", resolution: "2160p", duration_seconds: 5400 }, { file_id: "44", resolution: "1080p", duration_seconds: 5400 }], user_data: { played: false, last_file_id: "43" } });
    await playMovie(r, EPISODE);
    r.avplay.tick(5399000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "resolving", "no pick is made while the cap read is out");
    quality = "1080p";
    landed();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    assert.equal(completion(r).next?.fileId, "44", "the 1080p file fits the cap; the last-played 2160p file does not");
    r.controller.destroy();
});

const CAP_1080P: PlaybackDeps["resolutionCap"] = { quality: "1080p", ready: async () => undefined };

test("the Up Next prompt during playback offers the next episode file that fits the Resolution cap", async () => {
    const r = await episodeRig(undefined, CAP_1080P);
    r.catalog.episodeFiles.set("episode:s1e13", [{ file_id: "43", resolution: "2160p" }, { file_id: "44", resolution: "1080p" }]);
    r.catalog.watchOverrides.set("episode:s1e13", { versions: [{ file_id: "43", resolution: "2160p", duration_seconds: 5400 }, { file_id: "44", resolution: "1080p", duration_seconds: 5400 }] });
    await playMovie(r, EPISODE);
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.upNext?.next?.contentId, "episode:s1e13");
    assert.equal(view.upNext?.next?.fileId, "44", "the 1080p file fits the cap; the last-played 2160p file does not");
    r.controller.destroy();
});

test("the On Deck cards during playback start the file that fits the Resolution cap", async () => {
    const r = await episodeRig(undefined, CAP_1080P);
    const household = [...r.catalog.households.values()][0]!;
    household.sections = [{ id: "deck", sectionType: "continue_watching", title: "On Deck", items: ["movie:m0002"] }];
    r.catalog.fileIds.set("movie:m0001", "42");
    r.catalog.fileIds.set("movie:m0002", "uhd");
    r.server.items.set("movie:m0001", ["42"]);
    r.catalog.watchOverrides.set("movie:m0002", { versions: [{ file_id: "uhd", resolution: "2160p", duration_seconds: 5400 }, { file_id: "hd", resolution: "1080p", duration_seconds: 5400 }] });
    await playMovie(r, { ...MOVIE, contentId: "movie:m0001" });
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.upNext?.deck[0]?.contentId, "movie:m0002");
    assert.equal(view.upNext?.deck[0]?.fileId, "hd", "the 1080p file fits the cap; the last-played 2160p file does not");
    r.controller.destroy();
});

test("an expired pending progress answer at EOF offers Back without an impossible Retry", async () => {
    const r = await episodeRig();
    const id = await playMovie(r, EPISODE);
    const progress = r.h.fake.hold(`/playback/${id}/progress`);
    r.server.sessions.delete(id);
    await r.h.clock.advance(10000);
    const watchBefore = watchReads(r); // the next-episode lookup now runs from the start, as on Apple TV
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "finalizing");
    progress.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "failed");
    assert.equal(completion(r).failure, "session", "the final progress was refused before any lookup");
    assert.equal(completion(r).retryable, false);
    assert.equal(completion(r).next, undefined);
    r.controller.playNext();
    assert.equal(r.h.fake.requests.filter(request => request.method === "DELETE").length, 0);
    assert.equal(watchReads(r), watchBefore, "the end of playback looks up no successor");
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.back();
    assert.deepEqual(r.exits, ["back"]);
    r.controller.destroy();
});

test("a missing session during EOF STOP offers Back without a retry that can never succeed", async () => {
    const r = await episodeRig();
    const id = await playMovie(r, EPISODE);
    r.server.sessions.delete(id);
    const watchBefore = watchReads(r); // the next-episode lookup now runs from the start, as on Apple TV
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "failed");
    assert.equal(completion(r).retryable, false);
    assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
    r.controller.retryCompletion();
    r.controller.playNext();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
    assert.equal(bodies(r.h, "/start").length, 1);
    assert.equal(watchReads(r), watchBefore, "the end of playback looks up no successor");
    r.controller.back();
    assert.deepEqual(r.exits, ["back"]);
    r.controller.destroy();
});

for (const kind of ["audio", "quality"] as const) for (const result of ["refused", "accepted"] as const) {
    test(`EOF during a pending ${kind} change ${result === "refused" ? "completes the retained transport after refusal" : "does not complete its replacement"}`, async () => {
        const r = await episodeRig();
        r.server.next.push({ availableQualities: [{ label: "1080p-medium", height: 1080, bitrate_kbps: 6000, preserves_source: false }] });
        const id = await playMovie(r, EPISODE);
        const predecessor = r.avplay.listener;
        const response = r.h.fake.hold(`/playback/${id}/replan`);
        if (result === "refused") r.server.next.push({ terminal: "adaptation_unavailable" });
        if (kind === "audio") r.controller.selectAudio("file:42:audio:1");
        else r.controller.selectQuality("1080p-medium");
        await r.h.clock.advance(0);
        assert.equal(bodies(r.h, "/replan").length, 1);
        r.avplay.tick(5399000);
        predecessor?.onstreamcompleted();
        assert.equal(bodies(r.h, `/playback/${id}`).length, 0);
        response.release();
        await r.h.clock.advance(0);
        if (result === "refused") {
            assert.equal(completion(r).state, "ready");
            assert.equal(only(bodies(r.h, `/playback/${id}`)).position, 5399);
        } else {
            predecessor?.onstreamcompleted();
            assert.equal(bodies(r.h, `/playback/${id}`).length, 0);
            r.avplay.finishPrepare();
            await r.h.clock.advance(0);
            if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) r.avplay.finishSeek();
            await r.h.clock.advance(0);
            assert.equal(last(r.views).phase, "playing");
            r.avplay.listener?.onstreamcompleted();
            await r.h.clock.advance(0);
            assert.equal(completion(r).state, "ready");
        }
        assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
        assert.equal(bodies(r.h, "/start").length, 1);
        r.controller.destroy();
    });
}

test("EOF during a definitively failed track request still completes the retained transport", async () => {
    const r = await episodeRig();
    const id = await playMovie(r, EPISODE);
    const response = r.h.fake.hold(`/playback/${id}/replan`);
    r.h.fake.script(`/playback/${id}/replan`, problem(400, "validation_failed", "Track change refused"));
    r.controller.selectSubtitle("file:42:subtitle:0");
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/replan").length, 1);
    r.avplay.listener?.onstreamcompleted();
    response.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
    r.controller.destroy();
});

test("fresh watch failure offers Retry without resending confirmed STOP or leaking a next title", async () => {
    const r = await episodeRig();
    const id = await playMovie(r, EPISODE);
    r.catalog.removed.add(EPISODE.contentId);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "failed");
    assert.equal(completion(r).next, undefined);
    assert.equal(completion(r).retryable, true);
    r.catalog.removed.delete(EPISODE.contentId);
    r.controller.retryCompletion();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "ready");
    assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
    r.controller.destroy();
});

test("STOP authorization, installation, administrator and malformed receipt refusals never offer a successor", async () => {
    for (const refusal of [problem(403, "forbidden", "Forbidden"), problem(410, "playback_session_ended", "Ended"), problem(409, "installation_changed", "Changed"), { status: 200, body: { outcome: "applied" } }, { status: 200, body: { outcome: "replayed", stop_id: "administrator-stop" } }, { status: 200, body: { outcome: "stopped", accepted: { sequence: 1, position: "bad", is_paused: false } } }]) {
        const r = await episodeRig();
        const id = await playMovie(r, EPISODE);
        r.h.fake.script(`/playback/${id}`, refusal);
        const watchBefore = watchReads(r); // the next-episode lookup now runs from the start, as on Apple TV
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        assert.equal(completion(r).state, "failed");
        r.controller.playNext();
        assert.equal(bodies(r.h, "/start").length, 1);
        assert.equal(watchReads(r), watchBefore, "the end of playback looks up no successor");
        r.controller.destroy();
    }
});

test("unknown and different effective durations and premature EOF preserve the actual source sample", async () => {
    for (const duration of [0, 3600, 10000]) {
        const r = await episodeRig();
        r.server.next.push({ effectiveFileId: "43", durationSeconds: duration, timeline: { source_start_seconds: 100, player_start_seconds: 0, timeline_offset_seconds: 100 } });
        r.catalog.watchOverrides.set(EPISODE.contentId, { versions: [{ file_id: "42", duration_seconds: 5400 }, { file_id: "43", duration_seconds: duration, multi_episode_start: 2, multi_episode_end: 2 }] });
        const id = await playMovie(r, EPISODE);
        r.avplay.tick(11250);
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        assert.equal(only(bodies(r.h, `/playback/${id}`)).position, 111.25);
        assert.equal(completion(r).state, "ready");
        assert.equal(r.catalog.playbackWatched.has(EPISODE.contentId), false);
        r.controller.destroy();
    }
});

test("a failed successor START retries through the existing planner with one fresh attempt", async () => {
    const r = await episodeRig();
    await playMovie(r, EPISODE);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    r.server.next.push({ terminal: "temporarily_unavailable", retryable: true });
    r.controller.playNext();
    await r.h.clock.advance(0);
    const error = last(r.views);
    assert.equal(error.phase, "error");
    assert.equal(error.phase === "error" && error.retryable, true);
    r.controller.retryCompletion();
    r.controller.retryCompletion();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 3);
    assert.equal(new Set(bodies(r.h, "/start").map(body => body.playback_attempt_id)).size, 3);
    assert.equal(last(r.views).phase, "loading");
    r.controller.destroy();
    await r.h.clock.advance(0);
});

test("EOF arriving during a pending backward seek cannot become episode continuation", async () => {
    const r = await episodeRig();
    await playMovie(r, EPISODE);
    r.avplay.tick(5399000);
    r.controller.seekBy(-45);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "playing");
    assert.equal(r.h.fake.requests.some(q => q.method === "DELETE"), false);
    r.avplay.finishSeek();
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
    await r.h.clock.advance(0);
});

test("authority loss while the EOF STOP is out prevents old-scope resends and next starts", async () => {
    for (const action of ["profile", "account"]) {
        const r = await episodeRig();
        const id = await playMovie(r, EPISODE);
        // The authority goes while the STOP is out, so its answer arrives under no authority at all.
        const stop = r.h.fake.hold(`/playback/${id}`);
        const watchBefore = watchReads(r); // the next-episode lookup now runs from the start, as on Apple TV
        r.avplay.listener?.onstreamcompleted();
        await r.h.clock.advance(0);
        if (action === "profile") r.h.core.profiles.clear();
        else await r.h.core.session.logout();
        stop.release();
        await r.h.clock.advance(10000);
        r.controller.retryCompletion();
        r.controller.playNext();
        assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
        assert.equal(bodies(r.h, "/start").length, 1);
        assert.equal(watchReads(r), watchBefore, "the end of playback looks up no successor");
        r.controller.destroy();
    }
});

test("a pending progress administrator refusal wins over a later EOF", async () => {
    const r = await episodeRig();
    const id = await playMovie(r, EPISODE);
    const hold = r.h.fake.hold(`/playback/${id}/progress`);
    r.server.endByAdmin(id);
    await r.h.clock.advance(10000);
    const watchBefore = watchReads(r); // the next-episode lookup now runs from the start, as on Apple TV
    r.avplay.listener?.onstreamcompleted();
    hold.release();
    await r.h.clock.advance(0);
    assert.equal(completion(r).state, "failed");
    assert.equal(completion(r).retryable, false);
    assert.equal(bodies(r.h, `/playback/${id}`).length, 0);
    assert.equal(watchReads(r), watchBefore, "the end of playback looks up no successor");
    r.controller.destroy();
});

test("revoked PIN proof during EOF finalization removes the old authority and cannot offer next", async () => {
    const r = await rig("p-kid");
    r.h.fake.catalog = new FakeCatalog();
    r.server.items.set(EPISODE.contentId, ["42"]);
    const id = await playMovie(r, EPISODE);
    r.h.fake.changePin("p-kid", "1357");
    const watchBefore = watchReads(r); // the next-episode lookup now runs from the start, as on Apple TV
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["end:authority_changed"]);
    assert.equal(r.h.core.session.activeProfile, undefined);
    assert.equal(bodies(r.h, `/playback/${id}`).length, 1);
    assert.equal(watchReads(r), watchBefore, "the end of playback looks up no successor");
    r.controller.playNext();
    assert.equal(bodies(r.h, "/start").length, 1);
    r.controller.destroy();
});

test("refusals before playing: not configured, installation changed, terminal start", async () => {
    const unconfigured = await rig();
    unconfigured.server.configured = false;
    unconfigured.controller.play(MOVIE);
    await unconfigured.h.clock.advance(0);
    assert.deepEqual(ops(unconfigured.h), ["GET /playback/capabilities"]);
    const a = last(unconfigured.views);
    assert.deepEqual(a.phase === "error" ? a.error : undefined, { kind: "unavailable" });

    const moved = await rig();
    moved.h.fake.script("/playback/start", { status: 409, headers: { "Content-Type": "application/problem+json" }, body: fixture("playback_installation_changed") });
    moved.controller.play(MOVIE);
    await moved.h.clock.advance(0);
    const b = last(moved.views);
    assert.deepEqual(b.phase === "error" ? b.error : undefined, { kind: "installation_changed" });

    const terminal = await rig();
    terminal.server.next.push({ terminal: "source_unreadable" });
    terminal.controller.play(MOVIE);
    await terminal.h.clock.advance(0);
    const c = last(terminal.views);
    assert.deepEqual(c.phase === "error" ? c.error : undefined, {
        kind: "terminal",
        reason: "source_unreadable",
        message: "Cannot play: source_unreadable",
        retryable: false,
    });
    assert.deepEqual(terminal.avplay.urls, []);
});

test("the account token is never added to a media URL on another origin", async () => {
    const r = await rig();
    r.server.next.push({ url: (id) => `https://node.example.test/stream/v3/${id}?st=node-signed` });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const id = only(sessionIds(r.server));
    assert.deepEqual(r.avplay.urls, [`https://node.example.test/stream/v3/${id}?st=node-signed`]);
});

// Synthetic signed query with percent-encoding the server signed byte-for-byte, then a fragment the HTTP request never carries.
const FRAGMENT_QUERY = "st=fix%2Bture%20a";
for (const site of ["same", "other"] as const) test(`a ${site}-origin media URL with a fragment opens with ${site === "same" ? "one token in its query" : "no account token"}`, async () => {
    const r = await rig();
    const origin = site === "same" ? "" : "https://node.example.test";
    r.server.next.push({ url: (id) => `${origin}/api/v2/stream/${id}/video.mkv?${FRAGMENT_QUERY}#chapter` });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const id = only(sessionIds(r.server));
    const token = only(playbackRequests(r.h).filter((request) => request.path === "/playback/start")).headers.authorization?.replace(/^Bearer /, "") ?? "";
    assert.notEqual(token, "");
    const opened = new URL(only(r.avplay.urls));
    assert.equal(opened.origin, site === "same" ? r.h.fake.origin : "https://node.example.test");
    assert.equal(opened.pathname, `/api/v2/stream/${id}/video.mkv`);
    // `search` is what the HTTP request sends: the signed query unchanged, then exactly one credential on our own origin only.
    assert.equal(opened.search, site === "same" ? `?${FRAGMENT_QUERY}&token=${encodeURIComponent(token)}` : `?${FRAGMENT_QUERY}`);
    assert.deepEqual(opened.searchParams.getAll("token"), site === "same" ? [token] : []);
    assert.equal(opened.hash, "#chapter");
});

const SEEK_ENDINGS: readonly ("back" | "destroy")[] = ["back", "destroy"];
for (const ending of SEEK_ENDINGS) {
    test(`${ending} during a local seek waits for its callback before closing AVPlay`, async () => {
        const r = await rig();
        await playMovie(r);
        r.avplay.tick(30000);
        r.controller.seekBy(-10);
        const calls = r.avplay.calls.length;
        r.controller[ending]();
        assert.equal(r.avplay.calls.length, calls, "no AVPlay call during the pending seek");
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
        assert.equal(r.avplay.state, "NONE", "the old stream must close after the seek settles");
        assert.deepEqual(r.avplay.calls.slice(calls), ["close"]);
        assert.deepEqual(r.exits, ending === "back" ? ["back"] : []);
    });
}

test("a replacement transport waits for the old resume seek, including its failure callback", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "READY");
    r.controller.play({ ...MOVIE, fileId: "43", startSeconds: 0 });
    await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, 1, "the new open must wait for the old seek");
    r.avplay.finishSeek("UnknownError");
    await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, 2);
    assert.equal(bodies(r.h, "/replan").length, 0, "a stale seek failure cannot replan");
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(r.avplay.calls.filter((call) => call === "play").length, 1);
});

test("a scrub resume survives server re-anchoring and replacement preparation", async () => {
    const r = await rig();
    r.server.next.push({ timeline: { can_seek_anywhere: false } });
    await playMovie(r);
    r.controller.setPaused(true);
    r.controller.seekToSeconds(45);
    r.controller.setPaused(false);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "playing");
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("a paused seek that needs server re-anchoring remains paused after preparing the new plan", async () => {
    const r = await rig();
    r.server.next.push({ timeline: { can_seek_anywhere: false } });
    await playMovie(r);
    r.controller.togglePause();
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.seekBy(10);
    await r.h.clock.advance(0);
    assert.equal(only(bodies(r.h, "/replan")).operation, "seek_reanchor");
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PAUSED");
    assert.equal(last(r.views).phase, "paused");
    await r.h.clock.advance(10000);
    assert.equal(only(bodies(r.h, "/progress")).is_paused, true);
});

test("a newly mounted controller also waits for the previous controller's pending seek", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.seekBy(10);
    r.controller.destroy();
    const replacement = new PlaybackController({
        session: r.h.core.session,
        avplay: r.avplay,
        clock: r.h.clock,
        randomBytes: (bytes) => bytes.fill(99),
        device: { model: "QN55Q60AAFXZA", appVersion: "0.1.0" },
        exits: { onBack: () => undefined, onEnd: () => undefined, onError: () => undefined },
    });
    replacement.play({ ...MOVIE, fileId: "43" });
    await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, 1);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, 2);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    replacement.destroy();
    assert.equal(r.avplay.state, "NONE");
});

// PlayerViewModel's start failure (silo-apple main 449ba476, PlayerViewModel.swift:6866-6877) shows the error's own description,
// which APIv2Client words from a problem's detail, else its title (#760). Auger keeps only the status and problem type: the
// server's free text can carry private values onto a shared living-room screen (#887).
test("a refused start keeps its status and problem type for the error page, never the server's text", async () => {
    const detailed = await rig();
    detailed.h.fake.script("/playback/start", { status: 400, headers: { "Content-Type": "application/problem+json" }, body: { type: "https://silo.example/problems/validation_failed", title: "Rejected", status: 400, detail: "The file is offline." } });
    detailed.controller.play(MOVIE);
    await detailed.h.clock.advance(0);
    const withDetail = last(detailed.views);
    assert.ok(withDetail.phase === "error" && withDetail.error.kind === "server");
    assert.deepEqual(withDetail.error.reason, { status: 400, problemId: "validation_failed" });
    detailed.controller.destroy();

    const titled = await rig();
    titled.h.fake.script("/playback/start", { status: 400, headers: { "Content-Type": "application/problem+json" }, body: { type: "https://silo.example/problems/validation_failed", title: "Rejected", status: 400 } });
    titled.controller.play(MOVIE);
    await titled.h.clock.advance(0);
    const withTitle = last(titled.views);
    assert.ok(withTitle.phase === "error" && withTitle.error.kind === "server");
    assert.deepEqual(withTitle.error.reason, { status: 400, problemId: "validation_failed" });
    titled.controller.destroy();

    // Synthetic markers shaped like the private values the S95C showed: a URL, an email address and credentials.
    const markers = ["https://private.example.test/media/SYNTH-URL-7f3a", "synthetic.viewer@example.test", "SYNTH-TOKEN-3b9c", "SYNTH-PASSWORD-51d2"];
    const exposed = await rig();
    exposed.h.fake.script("/playback/start", { status: 404, headers: { "Content-Type": "application/problem+json" }, body: { type: "https://silo.example/problems/not_found", title: `Missing for ${markers[1]}`, status: 404, detail: `No media at ${markers[0]}?token=${markers[2]}&password=${markers[3]}` } });
    exposed.controller.play(MOVIE);
    await exposed.h.clock.advance(0);
    const withMarkers = last(exposed.views);
    assert.ok(withMarkers.phase === "error" && withMarkers.error.kind === "server");
    assert.deepEqual(withMarkers.error.reason, { status: 404, problemId: "not_found" });
    const published = JSON.stringify(exposed.views);
    for (const marker of markers) assert.ok(!published.includes(marker), `${marker} never reaches a view`);
    exposed.controller.destroy();

    const bare = await rig();
    bare.h.fake.script("/playback/start", { status: 400 });
    bare.controller.play(MOVIE);
    await bare.h.clock.advance(0);
    const withStatus = last(bare.views);
    assert.ok(withStatus.phase === "error" && withStatus.error.kind === "server");
    assert.deepEqual(withStatus.error.reason, { status: 400 });
    bare.controller.destroy();
});

// A field error names its code, which Apple's problem.localized words first (APIv2Models.swift:357-365) (#760).
test("a refused start keeps the problem's first field code for the error page", async () => {
    const r = await rig();
    r.h.fake.script("/playback/start", { status: 422, headers: { "Content-Type": "application/problem+json" }, body: { type: "https://silo.example/problems/validation_failed", title: "Invalid", status: 422, errors: [{ location: "body.media_id", code: "required" }, { location: "body.x", code: "invalid" }] } });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.error.kind === "server");
    assert.deepEqual(view.error.reason, { status: 422, problemId: "validation_failed", fieldCode: "required" });
    r.controller.destroy();
});

// APIv2Client.swift:66-68 reads the update prompt only for a 410 whose problem is client_upgrade_required. The wall still
// offers Retry, as Apple's does: isRetryablePlaybackFailure (PlayerViewModel.swift:6975-6977) is true for any start error
// that is not a terminal failure (#760).
test("only a 410 client_upgrade_required start asks for an update, and its wall still offers Retry", async () => {
    const problem = (status: number, id: string): Record<string, unknown> => ({ type: `https://silo.example/problems/${id}`, title: "Update required", status, detail: "Update the app." });
    const cases = [
        { status: 410, id: "client_upgrade_required", reason: { update: true } },
        { status: 400, id: "client_upgrade_required", reason: { status: 400, problemId: "client_upgrade_required" } },
        { status: 410, id: "gone", reason: { status: 410, problemId: "gone" } },
    ];
    for (const { status, id, reason } of cases) {
        const r = await rig();
        r.h.fake.script("/playback/start", { status, headers: { "Content-Type": "application/problem+json" }, body: problem(status, id) });
        r.controller.play(MOVIE);
        await r.h.clock.advance(0);
        const view = last(r.views);
        assert.ok(view.phase === "error" && view.error.kind === "server", `${status} ${id}`);
        assert.deepEqual(view.error.reason, reason, `${status} ${id}`);
        assert.equal(view.retryable, true, `${status} ${id}`);
        r.controller.destroy();
    }
});

// Apple's start that times out reads "The server didn't respond in time." (PlayerViewModel.swift:6839, 6866-6868) (#760).
test("a start the server never answers is a retryable no-response error", async () => {
    const r = await rig();
    for (let send = 0; send < 3; send++) r.h.fake.hold("/playback/start");
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    await r.h.clock.advance(60000);
    assert.equal(ops(r.h).filter(op => op === "POST /playback/start").length, 3, "the identical start is resent before giving up");
    const view = last(r.views);
    assert.ok(view.phase === "error");
    assert.deepEqual(view.error, { kind: "network", noResponse: true });
    assert.equal(view.retryable, true);
    r.controller.destroy();
});

test("a start resend honors Retry-After and keeps its operation identity", async () => {
    const r = await rig();
    r.h.fake.script("/playback/start", { status: 503, headers: { "Retry-After": "30" } });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1);
    await r.h.clock.advance(29999);
    assert.equal(bodies(r.h, "/start").length, 1, "the server requested thirty seconds");
    await r.h.clock.advance(1);
    const starts = bodies(r.h, "/start");
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[1], starts[0]);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(r.controller.incidentTrace()?.recovered, false);
    r.avplay.tick(r.avplay.positionMs + 1000);
    const trace = r.controller.incidentTrace();
    assert.ok(trace);
    const incident = playbackIncident(trace);
    assert.equal(incident?.code, "http_503");
    assert.equal(incident?.rs, 1);
    assert.equal(incident?.out, "recovered");
    r.controller.destroy();
});

test("an authority change aborts a Retry-After wait without resending", async () => {
    const r = await rig();
    r.h.fake.script("/playback/start", { status: 503, headers: { "Retry-After": "30" } });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.h.core.profiles.clear();
    await r.h.clock.advance(30000);
    assert.equal(bodies(r.h, "/start").length, 1);
    assert.deepEqual(r.exits, ["end:authority_changed"]);
});

test("an HTTP media plan fails without sending its signed credential to AVPlay", async () => {
    const r = await rig();
    r.server.next.push({ url: (id) => `http://node.example.test/stream/${id}?st=node-signed` });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.urls, []);
    assert.equal(last(r.views).phase, "error");
    assert.equal(ops(r.h)[ops(r.h).length - 1], "DELETE /playback/S1");
    assert.equal(bodies(r.h, "/replan").length, 0, "an insecure URL must not trigger client route selection");
});

const SEEK_RESULTS: readonly ("success" | "failure")[] = ["success", "failure"];
for (const result of SEEK_RESULTS) {
    test(`a codec failure during a local seek is replanned after seek ${result}`, async () => {
        const r = await rig();
        await playMovie(r);
        r.avplay.tick(30000);
        r.controller.seekBy(-10);
        const calls = r.avplay.calls.length;
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        assert.equal(bodies(r.h, "/replan").length, 0);
        assert.equal(r.avplay.calls.length, calls, "no transport call during seek");
        r.avplay.finishSeek(result === "failure" ? "NotSupportedError" : undefined);
        await r.h.clock.advance(0);
        const replan = only(bodies(r.h, "/replan"));
        assert.deepEqual(replan.failure, { classification: "avplay_playback_error" });
        assert.equal(replan.position_seconds, result === "success" ? 20 : 30);
        assert.equal(r.avplay.urls.length, 2, "the server's replacement transport opens once");
        r.avplay.finishPrepare();
        await r.h.clock.advance(0);
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
        assert.equal(r.avplay.state, "PLAYING");
    });
}

test("backgrounding stops the session once and never reports progress or resumes afterward", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(32000);
    r.controller.background();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "NONE");
    const view = last(r.views);
    assert.deepEqual(view.phase === "error" ? view.error : undefined, { kind: "backgrounded" });
    assert.equal(only(bodies(r.h, `/playback/${id}`)).position, 32);
    const count = ops(r.h).length;
    r.controller.background();
    await r.h.clock.advance(60000);
    assert.equal(ops(r.h).length, count);
    assert.deepEqual(r.exits, []);
    r.controller.dismissError();
    assert.deepEqual(r.exits, ["error:backgrounded"]);
});

test("an approval to start playback received after backgrounding is stopped without opening AVPlay", async () => {
    const r = await rig();
    const held = r.h.fake.hold("/playback/start");
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.controller.background();
    held.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.urls, []);
    assert.equal(ops(r.h)[ops(r.h).length - 1], "DELETE /playback/S1");
    assert.equal(last(r.views).phase, "error");
    assert.deepEqual(r.exits, []);
});

test("backgrounding during a failed seek cancels its deferred replan and closes after settlement", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.seekBy(10);
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    const calls = r.avplay.calls.length;
    r.controller.background();
    assert.equal(r.avplay.calls.length, calls);
    r.avplay.finishSeek("NotSupportedError");
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "NONE");
    assert.equal(bodies(r.h, "/replan").length, 0);
    const view = last(r.views);
    assert.deepEqual(view.phase === "error" ? view.error : undefined, { kind: "backgrounded" });
});

const HDR = { hdr10: true, hdr10_plus: false, hlg: false, dolby_vision_profiles: [] };

type PanelAnswer = boolean | "throw";

/** A `webapis` scope whose HDR probe answers `hdr`; `uhd` adds `productinfo.isUdPanelSupported`. */
function hdrPanel(hdr: PanelAnswer, uhd?: PanelAnswer): unknown {
    const answer = (result: PanelAnswer) => () => { if (result === "throw") throw new Error("unavailable"); return result; };
    return { webapis: { avinfo: { isHdrTvSupport: answer(hdr) }, ...(uhd === undefined ? {} : { productinfo: { isUdPanelSupported: answer(uhd) } }) } };
}

test("a supporting panel claims HDR10 on start and leaves HDR10+, HLG and Dolby Vision unclaimed", async () => {
    const r = await rig("p-owner", undefined, hdrPanel(true));
    const settings = new FakeSettings(r.h.fake);
    settings.hdrRows = true;
    settings.device("p-owner", r.h.core.session.http.deviceId).set(HDR_KEY, true);
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const start = only(bodies(r.h, "/playback/start"));
    const capabilities = start.client_capabilities as { hdr: boolean; hdr_details: unknown };
    const context = start.client_playback_context as { output: unknown; deliveries: { original_http: { hdr_details?: unknown }; hls: { hdr_details?: unknown } } };
    assert.equal(capabilities.hdr, true);
    assert.deepEqual(capabilities.hdr_details, HDR);
    assert.deepEqual(context.output, { hdr_details: HDR });
    assert.deepEqual(context.deliveries.original_http.hdr_details, HDR);
    assert.deepEqual(context.deliveries.hls.hdr_details, HDR);
    assert.equal(r.h.fake.requests.some(request => request.path.includes("player.dolby_vision_enabled")), false);
    r.controller.destroy();
});

test("HDR off, a throwing probe, or a missing probe sends today's SDR profile", async () => {
    for (const mode of ["off", "throw", "missing"] as const) {
        const r = await rig("p-owner", undefined, mode === "missing" ? { webapis: {} } : hdrPanel(mode === "throw" ? "throw" : true));
        const settings = new FakeSettings(r.h.fake);
        settings.hdrRows = true;
        settings.device("p-owner", r.h.core.session.http.deviceId).set(HDR_KEY, mode !== "off");
        r.controller.play(MOVIE);
        await r.h.clock.advance(0);
        const start = only(bodies(r.h, "/playback/start"));
        assert.deepEqual(start.client_capabilities, clientCapabilities());
        assert.deepEqual(start.client_playback_context, playbackContext("QN55Q60AAFXZA", "0.1.0"));
        r.controller.destroy();
    }
});

test("an unreadable HDR setting sends today's SDR profile on an HDR panel", async () => {
    const r = await rig("p-owner", undefined, hdrPanel(true));
    const settings = new FakeSettings(r.h.fake);
    settings.hdrRows = true;
    settings.device("p-owner", r.h.core.session.http.deviceId).set(HDR_KEY, true);
    r.h.fake.script(operations.effectiveSettings([HDR_KEY]).path, problem(403, "forbidden", "Setting unavailable"));
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const start = only(bodies(r.h, "/playback/start"));
    assert.deepEqual(start.client_capabilities, clientCapabilities());
    assert.deepEqual(start.client_playback_context, playbackContext("QN55Q60AAFXZA", "0.1.0"));
    r.controller.destroy();
});

test("an HDR panel claims HDR10 when the server offers no HDR setting", async () => {
    const r = await rig("p-owner", undefined, hdrPanel(true));
    new FakeSettings(r.h.fake);
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const start = only(bodies(r.h, "/playback/start"));
    assert.deepEqual((start.client_capabilities as { hdr_details: unknown }).hdr_details, HDR);
    r.controller.destroy();
});

function hdrClaim(body: Record<string, unknown>): unknown {
    const capabilities = body.client_capabilities as { hdr?: unknown; hdr_details?: unknown } | undefined;
    const context = body.client_playback_context as {
        output?: { hdr_details?: unknown };
        deliveries?: { original_http?: { hdr_details?: unknown }; hls?: { hdr_details?: unknown } };
    } | undefined;
    return {
        hdr: capabilities?.hdr,
        capabilities: capabilities?.hdr_details,
        output: context?.output?.hdr_details,
        original_http: context?.deliveries?.original_http?.hdr_details,
        hls: context?.deliveries?.hls?.hdr_details,
    };
}

function resolutionClaim(body: Record<string, unknown>): unknown {
    const capabilities = body.client_capabilities as { max_resolution?: unknown; video_decode?: readonly { codec?: unknown; max_width?: unknown; max_height?: unknown }[] } | undefined;
    return {
        max_resolution: capabilities?.max_resolution,
        video_decode: capabilities?.video_decode?.map(entry => [entry.codec, entry.max_height]),
    };
}

async function finishReplacement(r: Rig): Promise<void> {
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PLAYING");
}

test("a generic replan, a recovery replan and a replacement restart repeat the start HDR details and panel resolution", async () => {
    for (const [uhd, resolution] of [[true, "2160p"], [undefined, "1080p"], [false, "1080p"], ["throw", "1080p"]] as const) {
        const r = await rig("p-owner", undefined, hdrPanel(true, uhd));
        const settings = new FakeSettings(r.h.fake);
        settings.hdrRows = true;
        settings.device("p-owner", r.h.core.session.http.deviceId).set(HDR_KEY, true);
        r.server.next.push({ availableQualities: [{ label: "original", preserves_source: true }, { label: "1080p-medium", height: 1080, bitrate_kbps: 6000, preserves_source: false }] });
        const id = await playMovie(r);
        const start = only(bodies(r.h, "/playback/start"));
        const claimed = hdrClaim(start);
        assert.deepEqual(claimed, { hdr: true, capabilities: HDR, output: HDR, original_http: HDR, hls: HDR });
        const top = resolution === "2160p" ? 2160 : 1080;
        const sized = { max_resolution: resolution, video_decode: [["h264", 1080], ...(top === 2160 ? [["h264", 2160]] : []), ["hevc", top]] };
        assert.deepEqual(resolutionClaim(start), sized, String(uhd));

        r.controller.selectQuality("1080p-medium");
        await r.h.clock.advance(0);
        await finishReplacement(r);

        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await r.h.clock.advance(1000);
        await finishReplacement(r);

        r.server.sessions.delete(id);
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await r.h.clock.advance(2000);
        const starts = bodies(r.h, "/playback/start");
        const replans = bodies(r.h, "/replan");
        assert.deepEqual(replans.map(body => body.operation), ["quality_change", "track_change", "track_change"]);
        assert.equal(starts.length, 2);
        for (const body of [...replans, starts[1]]) {
            assert.ok(body);
            assert.deepEqual(hdrClaim(body), claimed);
            assert.deepEqual(resolutionClaim(body), sized, String(uhd));
        }
        r.controller.destroy();
    }
});

test("an empty language catalog still offers the Spoken language row when translation is off and the spoken language is unknown", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: false, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: true, limit: 5, used: 3, remaining: 2, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [] } } } });
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "running" } } });
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, audio: file.audio.map((track, index) => index === 0 ? { ...track, language: "und" } : track) });
    await playMovie(r);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.deepEqual(view.tracks.aiMenu?.menu.detected && [view.tracks.aiMenu.menu.detected.code, view.tracks.aiMenu.menu.detected.disabled], ["ai-detected-spoken-language", false]);
    assert.deepEqual(view.tracks.aiMenu?.menu.other, []);
    r.controller.startSubtitleAI("ai-detected-spoken-language");
    await r.h.clock.advance(0);
    assert.deepEqual(only(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate")).body, { media_file_id: "42", kind: "transcribe", source_index: 0, source_language: "", target_language: "", start_position: 12.5 });
    r.controller.destroy();
});

test("a failed audio versions read still offers transcription of the plan's selected audio", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: false, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: true, limit: 5, used: 3, remaining: 2, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [] } } } });
    r.h.fake.script("/catalog/items/movie-1/versions", ...Array.from({ length: 4 }, () => problem(500, "internal", "Internal")));
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "running" } } });
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    assert.ok(r.h.fake.requests.some(request => request.path === "/catalog/items/movie-1/versions"), "the versions read was made and failed");
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.deepEqual(view.tracks.aiMenu?.menu.detected && [view.tracks.aiMenu.menu.detected.code, view.tracks.aiMenu.menu.detected.disabled], ["ai-detected-spoken-language", false], "the menu stays, with the spoken-language row");
    r.controller.startSubtitleAI("ai-detected-spoken-language");
    await r.h.clock.advance(0);
    assert.deepEqual(only(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate")).body, { media_file_id: "42", kind: "transcribe", source_index: 0, source_language: "", target_language: "", start_position: 12.5 }, "the plan's selected audio is transcribed");
    r.controller.destroy();
});

test("while the audio versions read is still loading, the spoken language is not guessed, so no translation goes out in its place", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: true, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: false, remaining: 0, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "ja" }] } } } });
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "running" } } });
    const file = r.server.files.get("42");
    assert.ok(file);
    // No text track to translate from, and the spoken audio is Japanese.
    r.server.files.set("42", { ...file, inventory: [], audio: file.audio.map((track, index) => index === 0 ? { ...track, language: "ja" } : track) });
    const versions = r.h.fake.hold("/catalog/items/movie-1/versions");
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    r.controller.startSubtitleAI("ja");
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate").length, 0, "nothing goes out before the spoken language is known");
    versions.release();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    r.controller.startSubtitleAI("ja");
    await r.h.clock.advance(0);
    assert.deepEqual(only(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate")).body, { media_file_id: "42", kind: "transcribe", source_index: 0, source_language: "", target_language: "", start_position: 12.5 }, "once known, Japanese is transcribed, not transcribed and translated");
    r.controller.destroy();
});

test("Audio Retry while a transcription runs keeps the AI menu and its Cancel, and still starts nothing new", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: false, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: true, limit: 5, used: 3, remaining: 2, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [] } } } });
    r.h.fake.script("/catalog/items/movie-1/versions", ...Array.from({ length: 4 }, () => problem(500, "internal", "Internal")));
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "running" } } });
    r.h.fake.script("/subtitles/ai/jobs/opaque-job", ...Array.from({ length: 20 }, () => ({ status: 200, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "running", progress: 0.3 } } })));
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: [] });
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    r.controller.startSubtitleAI("ai-detected-spoken-language");
    await r.h.clock.advance(0);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.ai?.phase, "busy");
    r.h.fake.scripted.delete("/catalog/items/movie-1/versions");
    const reload = r.h.fake.hold("/catalog/items/movie-1/versions");
    r.controller.retryTrackInfo();
    await r.h.clock.advance(0);
    r.avplay.tick(13000);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.audio.state, "loading");
    assert.notEqual(view.tracks.aiMenu, undefined, "the running job's menu, and its Cancel, stay while the audio list reloads");
    const creates = r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate").length;
    r.controller.subtitleAIAction("cancel");
    r.controller.startSubtitleAI("ai-detected-spoken-language");
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate").length, creates, "no new request while the audio is unknown");
    reload.release();
    r.controller.destroy();
});

test("Audio Retry after a transcription fails keeps the failed panel and its Dismiss, and still starts nothing new", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: false, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: true, limit: 5, used: 3, remaining: 2, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [] } } } });
    r.h.fake.script("/catalog/items/movie-1/versions", ...Array.from({ length: 4 }, () => problem(500, "internal", "Internal")));
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "failed", error_message: "Provider could not decode the audio." } } });
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: [] });
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    r.controller.startSubtitleAI("ai-detected-spoken-language");
    await r.h.clock.advance(0);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.ai?.phase, "failed");
    r.h.fake.scripted.delete("/catalog/items/movie-1/versions");
    const reload = r.h.fake.hold("/catalog/items/movie-1/versions");
    r.controller.retryTrackInfo();
    await r.h.clock.advance(0);
    r.avplay.tick(13000);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.audio.state, "loading");
    assert.notEqual(view.tracks.aiMenu, undefined, "the failed job's panel, and its Dismiss, stay while the audio list reloads");
    assert.equal(view.tracks.ai?.message, "Provider could not decode the audio.", "with its reason");
    const creates = r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate").length;
    r.controller.startSubtitleAI("ai-detected-spoken-language");
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/subtitles/ai/translate").length, creates, "no new request while the audio is unknown");
    r.controller.subtitleAIAction("dismiss");
    r.avplay.tick(13500);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.ai?.phase, "idle", "Dismiss still acts on the job");
    reload.release();
    r.controller.destroy();
});

test("opening AI Subtitles after a failed quota read brings the balance back to the menu", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: true, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", problem(500, "internal", "Internal"), { status: 200, body: { limited: true, limit: 5, used: 1, remaining: 4, period: "month" } });
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en" }, { value: "fr" }] } } } });
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.ai?.quota, undefined, "the first read failed");
    r.controller.subtitleAIAction("open");
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.ai?.quota?.remaining, 4, "the menu's open read the balance again");
    r.controller.destroy();
});

test("a quota with no used count shows what remains, not zero used", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: false, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: true, limit: 5, remaining: 2, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en" }] } } } });
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.aiMenu?.quota, "2 remaining", "2 of 5 left, so never \"0 of 5 used\"");
    r.controller.destroy();
});

test("an empty language catalog with nothing else to offer shows no AI Subtitles… row", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: true, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: false, remaining: 0, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [] } } } });
    await playMovie(r);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.aiMenu, undefined, "no language row could run, so the row would open an empty menu");
    r.controller.destroy();
});

test("with the transcription quota unreadable, rows that rely on transcription are dimmed and the menu says why", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: false, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 6 }, () => problem(500, "internal", "Internal")));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en" }, { value: "fr" }] } } } });
    await playMovie(r);
    await r.h.clock.advance(5000);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.deepEqual(view.tracks.aiMenu?.menu.suggested.concat(view.tracks.aiMenu.menu.other).map(row => [row.code, row.disabled]), [["en", true], ["fr", true]], "SubtitleAI refuses transcription without a known balance, so the rows say so");
    assert.equal(view.tracks.aiMenu?.quota, "Transcription quota unavailable.");
    assert.equal(view.tracks.aiMenu?.quotaExhausted, false, "not the used-up warning");
    r.controller.destroy();
});

const SYNC_KEY = "external-f903db1c5624c46c4a2c20f2fd8cd247fc0d46e6471c91d4ddb651ae4e039448";
const syncState = (extra: Record<string, unknown> = {}) => ({ key: SYNC_KEY, media_file_id: "42", source: "external", language: "eng", format: "srt", label: "Movie.srt", timing: { offset_ms: 0, scale: 1 }, ...extra });
const syncJob = (status: string, extra: Record<string, unknown> = {}) => ({ id: "job-1", status, trigger: "manual", confidence: null, created_at: "2026-11-17T01:00:00.000Z", finished_at: null, ...extra });
function scriptSync(r: Rig, listed: Record<string, unknown>): void {
    r.h.fake.script("/subtitles/sync/status", { status: 200, body: { revision: "r", state: "available", allowed: true, auto_sync: true, external: true } });
    r.h.fake.script("/subtitles/42/sync", { status: 200, body: { subtitles: [listed] } });
}
const syncArtifact = (r: Rig) => ({ url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 });

test("a syncable subtitle shows its sync status after its attributes and its timing rows when selected", async () => {
    const r = await rig();
    scriptSync(r, syncState({ timing: { offset_ms: -3000, scale: 1 }, sync: syncJob("synced", { result: { offset_ms: -3000, scale: 1 } }) }));
    r.server.next.push({ subtitle: 0, subtitleArtifact: syncArtifact(r) });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nHello" });
    await playMovie(r);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    const syncable = view.tracks.subtitles.find(track => track.id === "file:42:subtitle:0");
    assert.match(syncable?.detail ?? "", /^.* · Synced −3\.0 s$/);
    assert.doesNotMatch(view.tracks.subtitles.find(track => track.id === "file:42:subtitle:1")?.detail ?? "", /Sync/, "a track the server cannot retime has no status");
    assert.equal(view.tracks.syncTiming?.key, SYNC_KEY);
    assert.equal(view.tracks.syncTiming?.canReset, true);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/subtitles/sync/status").length, 1);
    r.controller.selectSubtitle(undefined);
    r.controller.destroy();
});

test("a plan whose inventory names no sync key never asks the server about sync", async () => {
    const r = await rig();
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.map(({ sync_key: _unused, ...track }) => track) });
    await playMovie(r);
    assert.equal(r.h.fake.requests.some(request => request.path.startsWith("/subtitles/sync") || /^\/subtitles\/\d+\/sync/.test(request.path)), false);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.syncTiming, undefined);
    r.controller.destroy();
});

test("Sync to Audio reads the new timing and fetches the shown track's cues again", async () => {
    const r = await rig();
    scriptSync(r, syncState());
    r.server.next.push({ subtitle: 0, subtitleArtifact: syncArtifact(r) });
    r.h.fake.script("/captions?token=synthetic", ...Array.from({ length: 2 }, () => ({ status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nOld timing" })), { status: 200, text: "WEBVTT\n\n00:09.000 --> 00:11.000\nNew timing" });
    r.h.fake.script(`/subtitles/42/sync/${SYNC_KEY}`,
        { status: 202, body: { subtitle: syncState({ sync: syncJob("pending", { phase: "queued", progress: 0 }) }) } },
        { status: 200, body: { subtitle: syncState({ timing: { offset_ms: -3000, scale: 1 }, sync: syncJob("synced", { result: { offset_ms: -3000, scale: 1 } }) }) } });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.avplay.tick(12500);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "Old timing");
    r.controller.syncSubtitle(SYNC_KEY);
    await r.h.clock.advance(0);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.syncTiming?.inProgress, true);
    await r.h.clock.advance(3000);
    await r.h.clock.advance(0);
    assert.deepEqual(r.h.fake.requests.filter(request => request.path === "/captions?token=synthetic").map(request => request.cache), [undefined, "reload", "reload"], "once for the first listing, then again once the timing changed, past the HTTP cache");
    r.avplay.tick(10000);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "New timing");
    assert.equal(view.tracks.syncTiming?.inProgress, false);
    r.controller.destroy();
});

test("Reset Timing writes the identity behind the read's validator and reads the shown cues again", async () => {
    const r = await rig();
    scriptSync(r, syncState({ timing: { offset_ms: -3000, scale: 1 } }));
    r.server.next.push({ subtitle: 0, subtitleArtifact: syncArtifact(r) });
    r.h.fake.script("/captions?token=synthetic", ...Array.from({ length: 2 }, () => ({ status: 200, text: "WEBVTT\n\n00:09.000 --> 00:11.000\nSynced timing" })), { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nOriginal timing" });
    r.h.fake.script(`/subtitles/42/sync/${SYNC_KEY}`, { status: 200, headers: { ETag: "\"v3\"" }, body: { subtitle: syncState({ timing: { offset_ms: -3000, scale: 1 } }) } });
    r.h.fake.script(`/subtitles/42/sync/${SYNC_KEY}/timing`, { status: 200, body: { subtitle: syncState() } });
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.syncTiming?.canReset, true);
    r.controller.resetSubtitleTiming(SYNC_KEY);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    const put = r.h.fake.requests.find(request => request.method === "PUT" && request.path === `/subtitles/42/sync/${SYNC_KEY}/timing`);
    assert.equal(put?.headers["if-match"], "\"v3\"");
    assert.deepEqual(put?.body, { offset_ms: 0, scale: 1 });
    r.avplay.tick(12500);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.syncTiming?.canReset, false);
    assert.equal(view.captions?.text, "Original timing");
    assert.equal(r.h.fake.requests.filter(request => request.path === "/captions?token=synthetic").at(-1)?.cache, "reload");
    r.controller.destroy();
});

test("cues read before the first sync listing are read again whatever timing it shows, then only when it changes", async () => {
    // The plan names no timing, so the cues playback reads may predate the first listing: here they carry a retime another device then reset.
    const r = await rig();
    scriptSync(r, syncState());
    r.server.next.push({ subtitle: 0, subtitleArtifact: syncArtifact(r) });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:09.000 --> 00:11.000\nRetimed" }, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nOriginal" });
    const hold = r.h.fake.hold("/subtitles/sync/status");
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    hold.release();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    const reads = (): (RequestCache | undefined)[] => r.h.fake.requests.filter(request => request.path === "/captions?token=synthetic").map(request => request.cache);
    assert.deepEqual(reads(), [undefined, "reload"], "the first listing, at the original timing, still rereads cues read before it");
    r.avplay.tick(12500);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "Original");
    // Sync to Audio answers at once with the timing already in place: a newer answer, unchanged.
    r.h.fake.script(`/subtitles/42/sync/${SYNC_KEY}`, { status: 200, body: { subtitle: syncState({ sync: syncJob("already_synced", { result: { offset_ms: 0, scale: 1 } }) }) } });
    r.controller.syncSubtitle(SYNC_KEY);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.method === "POST" && request.path === `/subtitles/42/sync/${SYNC_KEY}`).length, 1, "the newer answer arrived");
    assert.deepEqual(reads(), [undefined, "reload"], "an unchanged timing reads nothing more");
    r.controller.destroy();
});

test("a timing reread keeps the shown cues until the new ones load, and a failed one keeps them and the secondary", async () => {
    const r = await secondaryRig();
    const file = r.server.files.get("42");
    assert.ok(file);
    // The primary (track 0) has the sync key; track 4 is the secondary.
    scriptSync(r, syncState());
    r.h.fake.scripted.delete("/captions?token=synthetic");
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nShown cues" }, { status: 500 }, { status: 500 }, { status: 500 });
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nSecondary line" });
    const statusHold = r.h.fake.hold("/subtitles/sync/status");
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    const refresh = r.h.fake.hold("/captions?token=synthetic");
    statusHold.release();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    r.avplay.tick(12500);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(r.controller.mediaEvidence()?.subtitle.load, "loaded");
    assert.equal(view.captions?.text, "Shown cues", "the cues stay while the reread is on its way");
    refresh.release();
    for (let step = 0; step < 8; step++) await r.h.clock.advance(5000);
    r.avplay.tick(12600);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(r.controller.mediaEvidence()?.subtitle.load, "loaded");
    assert.equal(view.captions?.text, "Shown cues", "a failed reread keeps the cues on screen");
    assert.notEqual(view.captions?.status, "failed");
    assert.equal(view.tracks.secondary?.selectedId, "file:42:subtitle:4", "and the secondary stays chosen");
    assert.equal(view.captions?.secondaryText, "Secondary line");
    r.controller.destroy();
});

test("a timing reread that arrives in parts keeps the shown cues until the whole file is in", async () => {
    const r = await rig();
    scriptSync(r, syncState());
    r.server.next.push({ subtitle: 0, subtitleArtifact: syncArtifact(r) });
    r.h.fake.script("/captions?token=synthetic",
        { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nOld timing" },
        { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nNew first\n\n", cut: true },
        { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nNew first\n\n00:20.000 --> 00:22.000\nNew second" });
    const hold = r.h.fake.hold("/subtitles/sync/status");
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    hold.release();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    r.avplay.tick(12500);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "Old timing", "a part of the reread does not replace the shown cues");
    await r.h.clock.advance(2000);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === "/captions?token=synthetic").length, 3);
    r.avplay.tick(12600);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "New first", "the whole reread replaces them");
    r.controller.destroy();
});

test("a timing reread that fails before any cues loaded takes the normal failure path, not an endless Loading", async () => {
    const r = await rig();
    scriptSync(r, syncState());
    r.server.next.push({ subtitle: 0, subtitleArtifact: syncArtifact(r) });
    const first = r.h.fake.hold("/captions?token=synthetic");
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nNever shown" }, ...Array.from({ length: 4 }, () => ({ status: 500 })));
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    for (let step = 0; step < 8; step++) await r.h.clock.advance(5000);
    first.release();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    assert.ok(r.h.fake.requests.filter(request => request.path === "/captions?token=synthetic" && request.cache === "reload").length >= 1, "the first listing started a reread while the first download was held");
    r.avplay.tick(12500);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.status, "failed", "the viewer is told the subtitle could not load");
    r.controller.destroy();
});

test("a secondary timing reread that fails before any cues loaded clears the secondary, as a first read that fails does", async () => {
    const r = await secondaryRig();
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.map(({ sync_key: _unused, ...track }, index) => index === 4 ? { ...track, sync_key: SYNC_KEY } : track) });
    scriptSync(r, syncState());
    const statusHold = r.h.fake.hold("/subtitles/sync/status");
    await playMovie(r);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    const first = r.h.fake.hold(SECONDARY_PATH);
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nNever shown" }, ...Array.from({ length: 4 }, () => ({ status: 500 })));
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    statusHold.release();
    for (let step = 0; step < 8; step++) await r.h.clock.advance(5000);
    first.release();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    assert.ok(r.h.fake.requests.filter(request => request.path === SECONDARY_PATH && request.cache === "reload").length >= 1, "the first listing started a reread while the first download was held");
    r.avplay.tick(12500);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.secondary?.selectedId, undefined, "no secondary is left chosen with no line");
    assert.equal(view.captions?.secondaryText, "");
    r.controller.destroy();
});

test("a failed timing reread of the secondary keeps its line and its selection", async () => {
    const r = await secondaryRig();
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.map(({ sync_key: _unused, ...track }, index) => index === 4 ? { ...track, sync_key: SYNC_KEY } : track) });
    scriptSync(r, syncState());
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nSecondary line" }, ...Array.from({ length: 4 }, () => ({ status: 500 })));
    r.h.fake.script(`/subtitles/42/sync/${SYNC_KEY}`,
        { status: 202, body: { subtitle: syncState({ sync: syncJob("pending", { phase: "queued", progress: 0 }) }) } },
        { status: 200, body: { subtitle: syncState({ timing: { offset_ms: -3000, scale: 1 }, sync: syncJob("synced", { result: { offset_ms: -3000, scale: 1 } }) }) } });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    r.controller.syncSubtitle(SYNC_KEY);
    await r.h.clock.advance(0);
    await r.h.clock.advance(3000);
    for (let step = 0; step < 8; step++) await r.h.clock.advance(5000);
    assert.ok(r.h.fake.requests.filter(request => request.path === SECONDARY_PATH).length >= 2, "the reread was tried");
    r.avplay.tick(12500);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.secondary?.selectedId, "file:42:subtitle:4");
    assert.equal(view.captions?.secondaryText, "Secondary line");
    r.controller.destroy();
});

test("leaving playback stops following a running sync job", async () => {
    const r = await rig();
    scriptSync(r, syncState({ sync: syncJob("running", { phase: "analyzing", progress: 0.4 }) }));
    r.h.fake.script(`/subtitles/42/sync/${SYNC_KEY}`, ...Array.from({ length: 50 }, () => ({ status: 200, body: { subtitle: syncState({ sync: syncJob("running", { phase: "analyzing", progress: 0.4 }) }) } })));
    await playMovie(r);
    await r.h.clock.advance(0);
    await r.h.clock.advance(3000);
    const polls = (): number => r.h.fake.requests.filter(request => request.method === "GET" && request.path === `/subtitles/42/sync/${SYNC_KEY}`).length;
    assert.equal(polls(), 1, "the job is followed while playing");
    r.controller.destroy();
    await r.h.clock.advance(30000);
    assert.equal(polls(), 1, "no sync read after playback ends");
});

test("a track retimed while it is not shown is read again when chosen, not served from cues kept in memory", async () => {
    // #701.1: the client keeps no cues for a track it is not drawing, and the server sends retimeable subtitles as private, no-cache with no
    // validator, so choosing the track again reads the new timing. This pins the client's half.
    const r = await secondaryRig();
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.map(({ sync_key: _unused, ...track }, index) => index === 4 ? { ...track, sync_key: SYNC_KEY } : track) });
    scriptSync(r, syncState());
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nOld timing" }, { status: 200, text: "WEBVTT\n\n00:09.000 --> 00:11.000\nNew timing" });
    r.h.fake.script(`/subtitles/42/sync/${SYNC_KEY}`,
        { status: 202, body: { subtitle: syncState({ sync: syncJob("pending", { phase: "queued", progress: 0 }) }) } },
        { status: 200, body: { subtitle: syncState({ timing: { offset_ms: -3000, scale: 1 }, sync: syncJob("synced", { result: { offset_ms: -3000, scale: 1 } }) }) } });
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    r.controller.syncSubtitle(SYNC_KEY);
    await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle(undefined);
    await r.h.clock.advance(3000);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    const reads = (): number => r.h.fake.requests.filter(request => request.path === SECONDARY_PATH).length;
    assert.equal(reads(), 1, "the retime landed while the track was not shown, so nothing was reread then");
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    assert.equal(reads(), 2, "choosing it again reads it");
    r.avplay.tick(10000);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.secondaryText, "New timing");
    r.controller.destroy();
});

test("the fake's HTTP cache keeps abort, holds and the request log: an aborted GET rejects even with a cached answer", async () => {
    const r = await rig();
    r.h.fake.modelHttpCache = true;
    const path = "/cache-probe";
    const url = `${r.h.fake.origin}/api/v2${path}`;
    r.h.fake.script(path, { status: 200, headers: { "Cache-Control": "max-age=60" }, text: "cached" });
    assert.equal(await (await r.h.fake.fetch(url, {})).text(), "cached");
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(r.h.fake.fetch(url, { signal: aborted.signal }), (error: unknown) => error instanceof DOMException && error.name === "AbortError", "a cache hit still honours an aborted signal");
    const hold = r.h.fake.hold(path);
    let answered = false;
    const held = r.h.fake.fetch(url, {}).then(response => { answered = true; return response.text(); });
    await r.h.clock.advance(0);
    assert.equal(answered, false, "a hold delays a cache hit like any read");
    hold.release();
    assert.equal(await held, "cached", "and it is still the cached copy, with the scripted replies untouched");
    assert.equal(r.h.fake.requests.filter(request => request.path === path).length, 1, "only the first read reached the network");
    assert.deepEqual(r.h.fake.cacheHits.filter(request => request.path === path).map(request => request.method), ["GET", "GET"], "the aborted and the held reads were cache hits, logged apart");
    // Browser rules: a no-cache answer is stored but never reused unrevalidated, and with no validator it goes to the network; a
    // force-cache or only-if-cached read takes any stored copy, fresh or not; reload goes to the network and replaces the copy.
    const stale = "/cache-probe-no-cache";
    const staleUrl = `${r.h.fake.origin}/api/v2${stale}`;
    r.h.fake.script(stale, { status: 200, headers: { "Cache-Control": "private, no-cache" }, text: "first" }, { status: 200, headers: { "Cache-Control": "private, no-cache" }, text: "second" }, { status: 200, headers: { "Cache-Control": "private, no-cache" }, text: "third" });
    assert.equal(await (await r.h.fake.fetch(staleUrl, {})).text(), "first");
    assert.equal(await (await r.h.fake.fetch(staleUrl, {})).text(), "second", "default mode does not reuse a no-cache copy");
    assert.equal(await (await r.h.fake.fetch(staleUrl, { cache: "force-cache" })).text(), "second", "force-cache reads the stored copy, stale or not");
    assert.equal(await (await r.h.fake.fetch(staleUrl, { cache: "only-if-cached", mode: "same-origin" })).text(), "second", "so does only-if-cached");
    assert.equal(await (await r.h.fake.fetch(staleUrl, { cache: "reload" })).text(), "third", "reload goes to the network");
    assert.equal(await (await r.h.fake.fetch(staleUrl, { cache: "force-cache" })).text(), "third", "and replaces the stored copy");
    await assert.rejects(r.h.fake.fetch(`${r.h.fake.origin}/api/v2/cache-probe-empty`, { cache: "only-if-cached", mode: "same-origin" }), TypeError, "only-if-cached with nothing stored fails, as in a browser");
    r.controller.destroy();
});

test("a hidden track's retime is not served from a stale cached copy: the server's no-cache sends the reread to the network", async () => {
    // The fake keeps a browser-style HTTP cache here (its rules are pinned by the cache probe test above). The server sends retimeable
    // subtitles as private, no-cache with no validator (silo-server internal/api/handlers/stream.go): the old cues stay stored, so a
    // client that read from the cache (force-cache, only-if-cached) would show them; the default mode goes to the network.
    // The new timing's cue is at 9 to 11 s, the old one at 12 to 14 s: the line at each time says which copy is drawn.
    const retimeHidden = async (cacheControl: string): Promise<{ reads: number; at10: string | undefined; at12: string | undefined }> => {
        const r = await secondaryRig();
        r.h.fake.modelHttpCache = true;
        const file = r.server.files.get("42");
        assert.ok(file);
        r.server.files.set("42", { ...file, inventory: file.inventory.map(({ sync_key: _unused, ...track }, index) => index === 4 ? { ...track, sync_key: SYNC_KEY } : track) });
        scriptSync(r, syncState());
        const headers = { "Cache-Control": cacheControl };
        r.h.fake.script(SECONDARY_PATH, { status: 200, headers, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nOld timing" }, { status: 200, headers, text: "WEBVTT\n\n00:09.000 --> 00:11.000\nNew timing" });
        r.h.fake.script(`/subtitles/42/sync/${SYNC_KEY}`,
            { status: 202, body: { subtitle: syncState({ sync: syncJob("pending", { phase: "queued", progress: 0 }) }) } },
            { status: 200, body: { subtitle: syncState({ timing: { offset_ms: -3000, scale: 1 }, sync: syncJob("synced", { result: { offset_ms: -3000, scale: 1 } }) }) } });
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await r.h.clock.advance(0);
        r.controller.selectSecondarySubtitle("file:42:subtitle:4");
        await r.h.clock.advance(0);
        r.controller.syncSubtitle(SYNC_KEY);
        await r.h.clock.advance(0);
        r.controller.selectSecondarySubtitle(undefined);
        await r.h.clock.advance(3000);
        for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
        r.controller.selectSecondarySubtitle("file:42:subtitle:4");
        for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
        const lineAt = (ms: number): string | undefined => {
            r.avplay.tick(ms);
            const view = last(r.views);
            return view.phase === "playing" ? view.captions?.secondaryText : undefined;
        };
        const result = { reads: r.h.fake.requests.filter(request => request.path === SECONDARY_PATH).length, at10: lineAt(10000), at12: lineAt(12500) };
        r.controller.destroy();
        return result;
    };
    assert.deepEqual(await retimeHidden("private, no-cache"), { reads: 2, at10: "New timing", at12: "" }, "the reread reaches the network past the stored old cues and shows the new timing");
});

test("Sync to Audio on a track shown as Secondary reads that track's cues again", async () => {
    const r = await secondaryRig();
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.map(({ sync_key: _unused, ...track }, index) => index === 4 ? { ...track, sync_key: SYNC_KEY } : track) });
    scriptSync(r, syncState());
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nOld timing" }, { status: 200, text: "WEBVTT\n\n00:09.000 --> 00:11.000\nNew timing" });
    r.h.fake.script(`/subtitles/42/sync/${SYNC_KEY}`,
        { status: 202, body: { subtitle: syncState({ sync: syncJob("pending", { phase: "queued", progress: 0 }) }) } },
        { status: 200, body: { subtitle: syncState({ timing: { offset_ms: -3000, scale: 1 }, sync: syncJob("synced", { result: { offset_ms: -3000, scale: 1 } }) }) } });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    r.avplay.tick(12500);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.secondaryText, "Old timing");
    r.controller.syncSubtitle(SYNC_KEY);
    await r.h.clock.advance(0);
    await r.h.clock.advance(3000);
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    const reads = r.h.fake.requests.filter(request => request.path === SECONDARY_PATH);
    assert.equal(reads.length, 2, "the secondary track is read again once its timing changed");
    assert.deepEqual(reads.map(request => request.cache), [undefined, "reload"], "the second read skips the HTTP cache");
    assert.equal(r.h.fake.requests.filter(request => request.path === "/captions?token=synthetic").length, 1, "the primary, not retimed, is not read again");
    r.avplay.tick(10000);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.secondaryText, "New timing");
    assert.equal(view.tracks.secondary?.selectedId, "file:42:subtitle:4");
    r.controller.destroy();
});

// SECONDARY (silo-apple main, TVPlayerInfoHUD SubtitlesPane): a second text track under the primary, where the app draws subtitles itself.
const SECONDARY_PATH = "/stream/11111111-1111-4111-8111-111111111111/subtitles/4.vtt?file_id=42&token=synthetic";
async function secondaryRig(): Promise<Rig> {
    const r = await rig();
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.map((track, index) => index === 4 ? { ...track, url: `${String(track.url)}&token=synthetic` } : track) });
    r.server.next.push({ subtitle: 0, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nPrimary line" });
    return r;
}

test("Secondary lists the file's other text sidecars while an app-drawn subtitle is shown, the primary dimmed", async () => {
    const r = await secondaryRig();
    await playMovie(r);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.selectedSubtitleId, "file:42:subtitle:0");
    assert.deepEqual(view.tracks.secondary?.choices.map(choice => [choice.id, choice.unavailable === true]), [["file:42:subtitle:0", true], ["file:42:subtitle:1", false], ["file:42:subtitle:4", false]], "bitmap and burn-in-only rows are not offered");
    assert.equal(view.tracks.secondary?.selectedId, undefined);
    r.controller.destroy();
});

test("Secondary reads the chosen sidecar, draws it under the primary and clears on Off", async () => {
    const r = await secondaryRig();
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nSecondary line" });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    r.avplay.tick(12500);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "Primary line");
    assert.equal(view.captions?.secondaryText, "Secondary line");
    assert.equal(view.tracks.secondary?.selectedId, "file:42:subtitle:4");
    r.controller.selectSecondarySubtitle(undefined);
    r.avplay.tick(12600);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.secondaryText, "");
    assert.equal(view.tracks.secondary?.selectedId, undefined);
    r.controller.destroy();
});

test("a secondary sidecar that ends early keeps its cues on screen and is refetched after 2 s, as the primary's is", async () => {
    const r = await secondaryRig();
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nFirst\n\n", cut: true });
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nFirst\n\n00:20.000 --> 00:22.000\nSecond" });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    r.avplay.tick(12500);
    let view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.secondaryText, "First", "the cues that arrived show while the file is fetched again");
    assert.equal(view.tracks.secondary?.selectedId, "file:42:subtitle:4", "the track stays chosen");
    assert.equal(r.h.fake.requests.filter(request => request.path.startsWith("/stream/") && request.path.includes("/subtitles/4.vtt")).length, 1);
    await r.h.clock.advance(2000);
    r.avplay.tick(21000);
    view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.secondaryText, "Second");
    assert.equal(r.h.fake.requests.filter(request => request.path.startsWith("/stream/") && request.path.includes("/subtitles/4.vtt")).length, 2);
    r.controller.destroy();
});

test("Secondary refuses the primary's own track and a track the app cannot draw", async () => {
    const r = await secondaryRig();
    await playMovie(r);
    await r.h.clock.advance(0);
    const reads = r.h.fake.requests.length;
    for (const id of ["file:42:subtitle:0", "file:42:subtitle:2", "file:42:subtitle:3", "file:42:subtitle:99"]) r.controller.selectSecondarySubtitle(id);
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.length, reads);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.secondary?.selectedId, undefined);
    r.controller.destroy();
});

test("turning the primary off, or choosing it as secondary's track, drops the secondary", async () => {
    const r = await secondaryRig();
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nSecondary line" });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    r.controller.selectSubtitle(undefined);
    for (let step = 0; step < 5; step++) await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.secondary, undefined, "no list without a primary");
    r.controller.destroy();
});

test("no Secondary list shows when the shown subtitle is not drawn by the app", async () => {
    const r = await rig();
    await playMovie(r);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.tracks.secondary, undefined);
    r.controller.destroy();
});

test("a replan that moves the primary's timing origin keeps the secondary sidecar on its own movie-timeline origin (#1077)", async () => {
    const r = await secondaryRig();
    const artifact = (origin: number) => ({ url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: origin });
    r.server.next.length = 0;
    r.server.next.push({ subtitle: 0, subtitleArtifact: artifact(0) }, { subtitle: 0, subtitleArtifact: artifact(5) });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nPrimary line" }, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nPrimary line" });
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nSecondary line" });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) r.avplay.finishSeek();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === SECONDARY_PATH).length, 1, "secondary sidecar stays on its own origin without refetching");
    r.avplay.tick(12500);
    const atMovieTime = last(r.views);
    assert.ok(atMovieTime.phase === "playing");
    assert.equal(atMovieTime.captions?.secondaryText, "Secondary line", "secondary cue aligns to its own movie-timeline timestamp (12.5s), not shifted by primary origin");
    assert.equal(atMovieTime.captions?.text, "", "primary cue shifted by its own +5s origin is not active at 12.5s");
    r.avplay.tick(17500);
    const atPrimaryOrigin = last(r.views);
    assert.ok(atPrimaryOrigin.phase === "playing");
    assert.equal(atPrimaryOrigin.captions?.text, "Primary line", "primary cue shows at 17.5s (12s + 5s origin)");
    assert.equal(atPrimaryOrigin.captions?.secondaryText, "", "secondary cue ended at 14.0s on its own timeline");
    r.controller.destroy();
});

test("a primary subtitle load that fails takes the chosen secondary with it, so no caption is left without its control", async () => {
    const r = await secondaryRig();
    r.h.fake.scripted.delete("/captions?token=synthetic");
    const hold = r.h.fake.hold("/captions?token=synthetic");
    r.h.fake.script("/captions?token=synthetic", { status: 404 });
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nSecondary line" });
    await playMovie(r);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    hold.release();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    r.avplay.tick(12500);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.status, "failed");
    assert.equal(view.tracks.secondary, undefined, "no list without a drawn primary");
    assert.equal(view.captions?.secondaryText, "", "and no second line drawn without its control");
    r.controller.destroy();
});

test("a replan that gives the secondary track a new session URL reads it again from that URL", async () => {
    const r = await secondaryRig();
    const artifact = { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 };
    r.server.next.length = 0;
    r.server.next.push({ subtitle: 0, subtitleArtifact: artifact }, { subtitle: 0, subtitleArtifact: artifact });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nPrimary line" });
    r.h.fake.script(SECONDARY_PATH, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nOld session" });
    const moved = SECONDARY_PATH.replace("token=synthetic", "token=synthetic2");
    r.h.fake.script(moved, { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nNew session" });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.selectSecondarySubtitle("file:42:subtitle:4");
    await r.h.clock.advance(0);
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.map((track, index) => index === 4 ? { ...track, url: String(track.url).replace("token=synthetic", "token=synthetic2") } : track) });
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) r.avplay.finishSeek();
    for (let step = 0; step < 4; step++) await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(request => request.path === moved).length, 1, "read from the new session's URL");
    r.avplay.tick(12500);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.secondaryText, "New session");
    r.controller.destroy();
});

test("an inventory URL that cannot be parsed is not offered as a secondary track and never breaks playback updates", async () => {
    const r = await secondaryRig();
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.map((track, index) => index === 4 ? { ...track, url: "http://[bad" } : track) });
    await playMovie(r);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.deepEqual(view.tracks.secondary?.choices.map(choice => choice.id), ["file:42:subtitle:0", "file:42:subtitle:1"]);
    r.controller.destroy();
});

test("the HUD's Now playing and Stats rows name the plan's audio track and follow pause", async () => {
    const r = await rig();
    await playMovie(r);
    const stats = (): NonNullable<Extract<PlaybackView, { phase: "playing" | "paused" }>["hud"]>["stats"] => {
        const view = last(r.views);
        assert.ok((view.phase === "playing" || view.phase === "paused") && view.hud !== undefined);
        return view.hud.stats;
    };
    // Info names the fake's file 42 track (English, EAC3, six channels); Stats gives the format the plan's recipe delivers (AAC stereo).
    assert.equal(stats().nowPlaying.find(row => row.label === "Audio")?.value, "English · EAC3 5.1");
    assert.equal(stats().playback.find(row => row.label === "Audio")?.value, "English · AAC Stereo");
    assert.deepEqual(stats().stream, [{ label: "Playback status", value: "Playing" }]);
    assert.equal(stats().engine.find(row => row.label === "Source")?.value !== undefined, true);
    r.controller.setPaused(true);
    await r.h.clock.advance(0);
    assert.deepEqual(stats().stream, [{ label: "Playback status", value: "Paused" }]);
    r.controller.destroy();
});

test("Stats reads CURRENT_BANDWIDTH through FakeAVPlay, omits invalid values, and never calls getStreamingProperty during seekTo", async () => {
    const r = await rig();
    r.avplay.streamingProperties = { CURRENT_BANDWIDTH: "17709368" };
    const stream = (): readonly { readonly label: string; readonly value: string }[] => {
        const view = last(r.views);
        assert.ok((view.phase === "playing" || view.phase === "paused") && view.hud !== undefined);
        return view.hud.stats.stream;
    };
    const throughput = (): string | undefined => stream().find(row => row.label === "Network throughput")?.value;

    await playMovie(r);
    assert.equal(throughput(), "17.7 Mbps");

    r.avplay.streamingProperties = { CURRENT_BANDWIDTH: "850000" };
    r.avplay.tick(r.avplay.positionMs + 1000);
    assert.equal(throughput(), "850 Kbps");

    let getterCallsDuringSeek = 0;
    let duringSeek = false;
    const baseGetter = r.avplay.getStreamingProperty.bind(r.avplay);
    r.avplay.getStreamingProperty = (propertyType: string): string => {
        if (duringSeek) getterCallsDuringSeek++;
        return baseGetter(propertyType);
    };

    duringSeek = true;
    r.controller.seekToSeconds(60);
    r.avplay.listener?.onbufferingstart();
    r.avplay.tick(r.avplay.positionMs + 1000);
    assert.equal(getterCallsDuringSeek, 0, "never calls getStreamingProperty while seekTo is outstanding");
    assert.equal(throughput(), undefined);
    duringSeek = false;
    r.avplay.streamingProperties = { CURRENT_BANDWIDTH: "15393984" };
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(throughput(), "15.4 Mbps");
    r.avplay.listener?.onbufferingcomplete();

    for (const invalid of ["0", "", "nan", "-500"]) {
        r.avplay.streamingProperties = { CURRENT_BANDWIDTH: invalid };
        r.avplay.tick(r.avplay.positionMs + 1000);
        assert.equal(throughput(), undefined, `omits ${JSON.stringify(invalid)}`);
    }
    r.avplay.getStreamingProperty = () => { throw new DOMException("not ready", "InvalidStateError"); };
    r.avplay.tick(r.avplay.positionMs + 1000);
    assert.equal(throughput(), undefined);
    assert.equal(r.avplay.calls.some(call => call.includes("getStreamingProperty")), false);
    r.controller.destroy();
});

test("PlaybackController reports Seeking, Rebuffering, Stalled, Reconnecting, Loading and Ended Playback status phases", async () => {
    const previousOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    const previousAddEventListener = Object.getOwnPropertyDescriptor(globalThis, "addEventListener");
    const previousRemoveEventListener = Object.getOwnPropertyDescriptor(globalThis, "removeEventListener");
    const events = new EventTarget();
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    Object.defineProperty(globalThis, "addEventListener", { value: events.addEventListener.bind(events), configurable: true });
    Object.defineProperty(globalThis, "removeEventListener", { value: events.removeEventListener.bind(events), configurable: true });
    try {
        const r = await rig();
        const settings = new FakeSettings(r.h.fake);
        settings.bufferingRows = true;
        settings.profile().set("playback.buffering_quality_mode" as never, "ask");
        r.server.next.push({
            availableQualities: [
                { label: "original", preserves_source: true },
                { label: "720p", height: 720, bitrate_kbps: 3000, preserves_source: false },
            ],
        });
        const statusValue = (): string | undefined => {
            const view = last(r.views);
            return (view.phase === "playing" || view.phase === "paused") ? view.hud?.stats.stream.find(row => row.label === "Playback status")?.value : undefined;
        };

        const id = await playMovie(r);
        assert.equal(statusValue(), "Playing");

        r.controller.setPaused(true);
        await r.h.clock.advance(0);
        assert.equal(statusValue(), "Paused");

        r.controller.seekToSeconds(30);
        assert.equal(statusValue(), "Seeking");
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
        assert.equal(statusValue(), "Paused");

        r.controller.setPaused(false);
        await r.h.clock.advance(0);
        assert.equal(statusValue(), "Playing");
        r.avplay.tick(r.avplay.positionMs + 1000);

        await r.h.clock.advance(11_000);
        r.avplay.listener?.onbufferingstart();
        assert.equal(statusValue(), "Rebuffering");

        Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
        events.dispatchEvent(new Event("offline"));
        assert.equal(statusValue(), "Reconnecting");

        Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
        events.dispatchEvent(new Event("online"));
        assert.equal(statusValue(), "Rebuffering");

        await r.h.clock.advance(6_000);
        assert.equal(statusValue(), "Stalled");

        // Seeking while already stalled skips pre-seek CURRENT_BANDWIDTH reads before seekTo starts.
        let bandwidthCalls = 0;
        r.avplay.getStreamingProperty = () => { bandwidthCalls++; return "17709368"; };
        r.controller.seekToSeconds(45);
        assert.equal(bandwidthCalls, 0);
        assert.equal(statusValue(), "Seeking");
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
        assert.equal(statusValue(), "Rebuffering");
        r.avplay.listener?.onbufferingcomplete();
        assert.equal(statusValue(), "Playing");

        const holdReplan = r.h.fake.hold(`/playback/${id}/replan`);
        r.controller.selectQuality("720p");
        assert.equal(statusValue(), "Loading");

        r.avplay.listener?.onstreamcompleted();
        assert.equal(statusValue(), "Ended");
        holdReplan.release();
        await r.h.clock.advance(0);
        r.controller.destroy();
    } finally {
        if (previousOnLine === undefined) delete (navigator as unknown as Record<string, unknown>).onLine;
        else Object.defineProperty(navigator, "onLine", previousOnLine);
        if (previousAddEventListener === undefined) delete (globalThis as unknown as Record<string, unknown>).addEventListener;
        else Object.defineProperty(globalThis, "addEventListener", previousAddEventListener);
        if (previousRemoveEventListener === undefined) delete (globalThis as unknown as Record<string, unknown>).removeEventListener;
        else Object.defineProperty(globalThis, "removeEventListener", previousRemoveEventListener);
    }
});

test("a buffering quality replan that fails after EOF still settles completion instead of freezing on Ended", async () => {
    const previousOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    try {
        const r = await rig();
        r.server.next.push(
            {
                availableQualities: [
                    { label: "original", preserves_source: true },
                    { label: "720p", height: 720, bitrate_kbps: 3000, preserves_source: false },
                ],
            },
            { terminal: "adaptation_unavailable", retryable: false },
        );
        const id = await playMovie(r);
        r.avplay.tick(r.avplay.positionMs + 1000);
        await r.h.clock.advance(11_000);
        const holdReplan = r.h.fake.hold(`/playback/${id}/replan`);
        r.avplay.listener?.onbufferingstart();
        await r.h.clock.advance(6_000);
        r.avplay.listener?.onstreamcompleted();
        const endedView = last(r.views);
        assert.ok(endedView.phase === "playing");
        assert.equal(endedView.hud?.stats.stream.find(row => row.label === "Playback status")?.value, "Ended");
        holdReplan.release();
        await r.h.clock.advance(0);
        assert.equal(last(r.views).phase, "completion");
        r.controller.destroy();
    } finally {
        if (previousOnLine === undefined) delete (navigator as unknown as Record<string, unknown>).onLine;
        else Object.defineProperty(navigator, "onLine", previousOnLine);
    }
});

// --- HLS playlists AVPlay cannot read (#650): the check runs before the blocking open and prepare ---

const DEFINE_PLAYLIST = [
    "#EXTM3U",
    "#EXT-X-VERSION:8",
    '#EXT-X-DEFINE:NAME="silo_query",VALUE="st=abc&token=xyz"',
    "#EXT-X-TARGETDURATION:2",
    "#EXTINF:2.000,",
    "segment/seg_0.ts?{$silo_query}",
    "#EXT-X-ENDLIST",
].join("\n");

const PLAIN_PLAYLIST = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:2",
    "#EXTINF:2.000,",
    "segment/seg_0.ts?st=abc",
    "#EXT-X-ENDLIST",
].join("\n");

const PLAYLIST_REPLY = (text: string) => ({ status: 200, text, headers: { "Content-Type": "application/vnd.apple.mpegurl" } });

function opens(r: Rig): string[] {
    return r.avplay.calls.filter(call => call.startsWith("open "));
}

async function playHls(r: Rig, delivery = "server_transcode_hls"): Promise<void> {
    r.server.next.push({ delivery, protocol: "hls", container: "mpegts", url: (id: string) => `/api/v2/stream/${id}?st=signed` });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
}

test("an HLS playlist that needs variable substitution is refused before AVPlay opens it (#650)", async () => {
    const warnings = mock.method(console, "warn", () => undefined);
    try {
        const r = await rig();
        r.h.fake.streamPlaylist = PLAYLIST_REPLY(DEFINE_PLAYLIST);
        await playHls(r);
        assert.deepEqual(opens(r), [], "AVPlay is never given the stream");
        assert.deepEqual(r.avplay.calls.filter(call => call !== "close"), [], "nothing reaches AVPlay but the cleanup close");
        const view = last(r.views);
        assert.equal(view.phase === "error" && view.error.kind, "playback_failed");
        assert.equal(ops(r.h).at(-1), "DELETE /playback/S1", "the session is stopped");
        assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [["Auger playback: the HLS playlist uses #EXT-X-DEFINE, which AVPlay cannot read (delivery server_transcode_hls)"]]);
        assert.equal(r.h.clock.scheduled, 0);
        r.controller.dismissError();
        assert.deepEqual(r.exits, ["error:playback_failed"]);
        r.controller.destroy();
    } finally {
        warnings.mock.restore();
    }
});

test("a segment address that still holds a variable is refused even without the define line (#650)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = PLAYLIST_REPLY(PLAIN_PLAYLIST.replace("st=abc", "{$silo_query}"));
    await playHls(r, "server_remux_hls");
    assert.deepEqual(opens(r), []);
    const view = last(r.views);
    assert.equal(view.phase === "error" && view.error.kind, "playback_failed");
    r.controller.destroy();
});

test("an HLS playlist AVPlay can read is opened as before, with the same address the check read (#650)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = PLAYLIST_REPLY(PLAIN_PLAYLIST);
    await playHls(r);
    const read = r.h.fake.requests.find(request => request.path.startsWith("/stream/"));
    assert.ok(read !== undefined);
    assert.equal(read.redirect, "error");
    assert.equal(read.headers.authorization, undefined, "the media token is in the address, as AVPlay would send it");
    assert.match(read.path, /\?st=signed&token=/);
    assert.equal(opens(r).length, 1);
    assert.equal(opens(r)[0], `open ${r.h.fake.origin}/api/v2${read.path}`);
    r.controller.destroy();
});

for (const [name, reply] of [["answers 404", { status: 404, text: "" }], ["answers 503", { status: 503, text: "" }]] as const) test(`a playlist the check cannot read (${name}) is left to AVPlay (#650)`, async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = reply;
    await playHls(r);
    assert.equal(opens(r).length, 1);
    r.controller.destroy();
});

test("a playlist that never answers is left to AVPlay after five seconds (#650)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = PLAYLIST_REPLY(DEFINE_PLAYLIST);
    r.h.fake.hold("/stream/5e550001-0000-4000-8000-000000000000");
    await playHls(r);
    assert.deepEqual(opens(r), []);
    await r.h.clock.advance(4999);
    assert.deepEqual(opens(r), []);
    await r.h.clock.advance(1);
    assert.equal(opens(r).length, 1);
    r.controller.destroy();
});

test("direct play reads no playlist (#650)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = PLAYLIST_REPLY(DEFINE_PLAYLIST);
    await playMovie(r);
    assert.deepEqual(r.h.fake.requests.filter(request => request.path.startsWith("/stream/")), []);
    assert.equal(opens(r).length, 1);
    r.controller.destroy();
});

test("a late HLS playlist check cannot change its replacement transport's incident trace", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const held = r.h.fake.hold(`/stream/${id}`, true);
    r.h.fake.streamPlaylist = PLAYLIST_REPLY(PLAIN_PLAYLIST);
    r.server.next.push({ delivery: "server_transcode_hls", protocol: "hls" });
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await r.h.clock.advance(0);
    const pending = r.controller.incidentTrace();
    assert.equal(pending?.stage, "playlist_check");
    assert.ok(r.h.fake.requests.some(request => request.path.startsWith(`/stream/${id}`)));

    r.server.next.push({ delivery: "original_http", protocol: "http_progressive" });
    r.controller.suspend();
    r.h.fake.script("/playback/capabilities", { status: 503, headers: { "Retry-After": "30" } });
    r.controller.restore();
    await r.h.clock.advance(1000);
    const replacement = r.controller.incidentTrace();
    assert.equal(replacement?.seq, pending.seq);
    assert.equal(replacement.stage, "avplay_prepare");
    assert.equal(replacement.done, "avplay_open");
    assert.equal(replacement.first?.code, "PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    held.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.controller.incidentTrace(), replacement);
    r.controller.destroy();
});

test("leaving while the playlist is being read opens nothing (#650)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = PLAYLIST_REPLY(PLAIN_PLAYLIST);
    const held = r.h.fake.hold("/stream/5e550001-0000-4000-8000-000000000000", true);
    await playHls(r);
    r.controller.back();
    held.release();
    await r.h.clock.advance(0);
    assert.deepEqual(opens(r), []);
    r.controller.destroy();
});

// The real shape (S95C, 20 Nov): a version 3 master with no define, 31 subtitle renditions, and a version 8 video variant with the define on line 3.
const MASTER_PATH = (id: string): string => `/api/v2/stream/${id}/master.m3u8?st=signed`;
const VARIANT_URI = "master.m3u8?silo_rendition=video&st=signed";

function masterPlaylist(): string {
    const subtitles = Array.from({ length: 31 }, (_, index) => `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Track ${index}",LANGUAGE="en",URI="master.m3u8?silo_rendition=subtitles&silo_track=${index}&st=signed"`);
    return ["#EXTM3U", "#EXT-X-VERSION:3", ...subtitles, '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x800,SUBTITLES="subs"', VARIANT_URI].join("\n");
}

function streams(variant: string, master = masterPlaylist()): (path: string) => { status: number; text: string } {
    return path => path.includes("silo_rendition=video") ? { status: 200, text: variant } : path.includes("silo_rendition=") ? { status: 200, text: "#EXTM3U\n#EXT-X-VERSION:3\n" } : { status: 200, text: master };
}

async function playMaster(r: Rig): Promise<void> {
    r.server.next.push({ delivery: "server_transcode_hls", protocol: "hls", container: "mpegts", url: MASTER_PATH });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
}

function streamReads(r: Rig): string[] {
    return r.h.fake.requests.filter(request => request.path.startsWith("/stream/")).map(request => request.path.replace(/&token=.*$/, ""));
}

test("a define that is only in the video variant is refused, reading the master and that one variant (#650)", async () => {
    const warnings = mock.method(console, "warn", () => undefined);
    try {
        const r = await rig();
        r.h.fake.streamPlaylist = streams(DEFINE_PLAYLIST);
        await playMaster(r);
        assert.deepEqual(opens(r), []);
        const view = last(r.views);
        assert.equal(view.phase === "error" && view.error.kind, "playback_failed");
        const id = sessionIds(r.server)[0] ?? "";
        assert.deepEqual(streamReads(r), [`/stream/${id}/master.m3u8?st=signed`, `/stream/${id}/master.m3u8?silo_rendition=video&st=signed`], "the master, then its first video variant; no subtitle rendition");
        assert.equal(warnings.mock.calls.length, 1);
        assert.equal(r.h.clock.scheduled, 0);
        r.controller.destroy();
    } finally {
        warnings.mock.restore();
    }
});

test("a master whose video variant is plain is opened after those two reads (#650)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = streams(PLAIN_PLAYLIST);
    await playMaster(r);
    assert.equal(streamReads(r).length, 2);
    assert.equal(opens(r).length, 1);
    r.controller.destroy();
});

test("a variant the check cannot read is left to AVPlay (#650)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = path => path.includes("silo_rendition=video") ? { status: 404, text: "" } : { status: 200, text: masterPlaylist() };
    await playMaster(r);
    assert.equal(opens(r).length, 1);
    r.controller.destroy();
});

test("a variant on another origin is not read (#650)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = { status: 200, text: masterPlaylist().replace(VARIANT_URI, "http://other.example.test/video.m3u8") };
    await playMaster(r);
    assert.equal(streamReads(r).length, 1);
    assert.equal(opens(r).length, 1);
    r.controller.destroy();
});

test("the master and the variant share one five-second budget (#650)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = streams(DEFINE_PLAYLIST);
    r.h.fake.hold("/stream/5e550001-0000-4000-8000-000000000000/master.m3u8?silo_rendition=video&st=signed");
    await playMaster(r);
    await r.h.clock.advance(4999);
    assert.deepEqual(opens(r), [], "the held variant read is still waiting");
    await r.h.clock.advance(1);
    assert.equal(opens(r).length, 1, "five seconds in all, then AVPlay gets it");
    r.controller.destroy();
});

// --- HLS links whose path carries the signed stream reference (#314, silo-server#6001): any query on them brings #EXT-X-DEFINE back ---

const SUBPATH_SERVER = "https://silo.example.test/silo";

/** Counts the account-token reads that end in a media URL. */
function mediaTokenReads(r: Rig): () => number {
    const read = r.h.core.session.mediaToken.bind(r.h.core.session);
    let count = 0;
    r.h.core.session.mediaToken = signal => {
        count++;
        return read(signal);
    };
    return () => count;
}

function transcodeReads(r: Rig): string[] {
    return r.h.fake.requests.filter(request => request.path.startsWith("/playback/transcode/")).map(request => request.path);
}

for (const [name, delivery, url, server] of [
    ["under /api/v2", "server_transcode_hls", (id: string) => `/api/v2/playback/transcode/${id}/st/si%2Bg.n-ed/master.m3u8`, undefined],
    ["at the server root", "server_transcode_hls", (id: string) => `/playback/transcode/${id}/st/si%2Bg.n-ed/master.m3u8`, undefined],
    ["of a remux", "server_remux_hls", (id: string) => `/api/v2/playback/transcode/${id}/st/si%2Bg.n-ed/master.m3u8`, undefined],
    ["under /api/v2 behind a path prefix", "server_transcode_hls", (id: string) => `/api/v2/playback/transcode/${id}/st/si%2Bg.n-ed/master.m3u8`, SUBPATH_SERVER],
    ["at the server root behind a path prefix", "server_transcode_hls", (id: string) => `/playback/transcode/${id}/st/si%2Bg.n-ed/master.m3u8`, SUBPATH_SERVER],
] as const) test(`a path-referenced HLS link ${name} is checked and opened exactly as published (#314)`, async () => {
    const r = await rig("p-owner", server);
    const tokens = mediaTokenReads(r);
    r.h.fake.streamPlaylist = PLAYLIST_REPLY(PLAIN_PLAYLIST);
    r.server.next.push({ delivery, protocol: "hls", container: "mpegts", url });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const published = url(only(sessionIds(r.server)));
    assert.deepEqual(r.avplay.urls, [`${r.h.fake.origin}${published}`]);
    assert.deepEqual(transcodeReads(r), [published.replace("/api/v2", "")], "the playlist check reads the same address, with no query");
    assert.equal(tokens(), 0, "no account token is read for a link that does not need one");
    assert.doesNotMatch(JSON.stringify(only(bodies(r.h, "/start"))), /hls_variable_substitution/, "AVPlay cannot substitute playlist variables");
    r.controller.destroy();
});

test("an absolute same-origin path-referenced HLS link keeps its published bytes, and one on another origin is untouched (#314)", async () => {
    for (const origin of ["https://silo.example.test", "https://node.example.test"]) {
        const r = await rig();
        r.server.next.push({ delivery: "server_transcode_hls", protocol: "hls", url: id => `${origin}/playback/transcode/${id}/st/si%2Bg.n-ed/master.m3u8` });
        r.controller.play(MOVIE);
        await r.h.clock.advance(0);
        assert.deepEqual(r.avplay.urls, [`${origin}/playback/transcode/${only(sessionIds(r.server))}/st/si%2Bg.n-ed/master.m3u8`]);
        r.controller.destroy();
    }
});

const HLS_PLAN = { delivery: "server_transcode_hls", protocol: "hls" } as const;
for (const [name, plan, url, server] of [
    ["an HLS link with ?st=", HLS_PLAN, (id: string) => `/api/v2/playback/transcode/${id}/master.m3u8?st=signed`, undefined],
    ["an HLS link with /st/ under /stream", HLS_PLAN, (id: string) => `/api/v2/stream/${id}/st/signed/master.m3u8`, undefined],
    ["an HLS link with an empty reference", HLS_PLAN, (id: string) => `/api/v2/playback/transcode/${id}/st//master.m3u8`, undefined],
    ["an HLS link with a segment after the reference", HLS_PLAN, (id: string) => `/api/v2/playback/transcode/${id}/st/signed/720p/master.m3u8`, undefined],
    ["an HLS link to another playlist name", HLS_PLAN, (id: string) => `/api/v2/playback/transcode/${id}/st/signed/video.m3u8`, undefined],
    ["an HLS link below an unknown prefix", HLS_PLAN, (id: string) => `/other/playback/transcode/${id}/st/signed/master.m3u8`, undefined],
    ["an HLS link outside the server's path prefix", HLS_PLAN, (id: string) => `https://silo.example.test/playback/transcode/${id}/st/signed/master.m3u8`, SUBPATH_SERVER],
    ["an HLS link under a sibling of the server's path prefix", HLS_PLAN, (id: string) => `https://silo.example.test/silo2/playback/transcode/${id}/st/signed/master.m3u8`, SUBPATH_SERVER],
    ["a direct file with the reference in its path", {}, (id: string) => `/api/v2/playback/transcode/${id}/st/signed/master.m3u8`, undefined],
    ["a direct file", {}, (id: string) => `/api/v2/stream/${id}/video.mkv?st=signed`, undefined],
] as const) test(`${name} still carries the account token (#314)`, async () => {
    const r = await rig("p-owner", server);
    r.server.next.push({ ...plan, url });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const published = url(only(sessionIds(r.server)));
    const address = published.startsWith("/") ? `${r.h.fake.origin}${published}` : published;
    const token = encodeURIComponent(await r.h.core.session.mediaToken());
    assert.deepEqual(r.avplay.urls, [`${address}${address.includes("?") ? "&" : "?"}token=${token}`]);
    r.controller.destroy();
});

test("seek, quality and failure replans and a warm restore all open a path-referenced HLS link as published (#314)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = PLAYLIST_REPLY(PLAIN_PLAYLIST);
    const link = (reference: string) => ({
        ...HLS_PLAN,
        url: (id: string) => `/api/v2/playback/transcode/${id}/st/${reference}/master.m3u8`,
        timeline: { can_seek_anywhere: false },
        availableQualities: [{ label: "720p", height: 720, bitrate_kbps: 3000, preserves_source: false }],
    });
    r.server.next.push(link("start"), link("seek"), link("quality"), link("failure"));
    const id = await playMovie(r);
    const address = (reference: string): string => `${r.h.fake.origin}/api/v2/playback/transcode/${id}/st/${reference}/master.m3u8`;
    const settle = async (): Promise<void> => {
        await r.h.clock.advance(0);
        r.avplay.finishPrepare();
        await r.h.clock.advance(0);
        if (r.avplay.calls.at(-1)?.startsWith("seekTo")) r.avplay.finishSeek();
        await r.h.clock.advance(0);
        assert.equal(r.avplay.state, "PLAYING");
    };
    r.avplay.tick(30_000);
    r.controller.seekBy(-10);
    await settle();
    r.controller.selectQuality("720p");
    await settle();
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle();
    assert.deepEqual(bodies(r.h, "/replan").map(body => body.operation), ["seek_reanchor", "quality_change", "failure_recovery"]);

    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.match(r.avplay.calls.at(-1) ?? "", /^restoreAsync /);
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.urls, ["start", "seek", "quality", "failure", "failure"].map(address));
    r.controller.destroy();
});

test("a path-referenced HLS playlist with #EXT-X-DEFINE or a variable in a segment is still refused before AVPlay opens it (#314)", async () => {
    const warnings = mock.method(console, "warn", () => undefined);
    try {
        for (const playlist of [DEFINE_PLAYLIST, PLAIN_PLAYLIST.replace("st=abc", "{$silo_query}")]) {
            const r = await rig();
            r.h.fake.streamPlaylist = PLAYLIST_REPLY(playlist);
            r.server.next.push({ ...HLS_PLAN, url: id => `/api/v2/playback/transcode/${id}/st/signed/master.m3u8` });
            r.controller.play(MOVIE);
            await r.h.clock.advance(0);
            assert.equal(transcodeReads(r).length, 1);
            assert.deepEqual(opens(r), []);
            const view = last(r.views);
            assert.equal(view.phase === "error" && view.error.kind, "playback_failed");
            r.controller.destroy();
        }
    } finally {
        warnings.mock.restore();
    }
});

// --- Incident capture (#873): the report follows the failed attempt from Play through recovery ---

test("a failed capped HLS attempt after a working Direct Play reports only its own plan, settings, stage and position (#864)", async () => {
    const warnings = mock.method(console, "warn", () => undefined);
    try {
        const r = await rig();
        const collector = new DiagnosticsCollector({ appVersion: "0.4.0", tvModel: "QA77S95CAWXXY" }, r.h.clock);
        const firstScope = collector.beginPlaybackSession();
        await playMovie(r);
        r.avplay.tick(r.avplay.positionMs + 1000);
        const firstTrace = r.controller.incidentTrace();
        assert.ok(firstTrace !== undefined);
        assert.ok(firstTrace.plan !== undefined && firstTrace.plan.delivery !== "server_transcode_hls");
        assert.equal(firstTrace.shown, true);
        assert.equal(collector.recordPlaybackIncident(firstScope, firstTrace), undefined, "a clean Direct Play is no incident");
        collector.recordPlaybackStats({
            nowPlaying: [],
            playback: [{ label: "Playback", value: "Direct play · MKV" }],
            stream: [{ label: "Playback status", value: "Playing" }],
            engine: [{ label: "Delivery", value: "Original HTTP" }],
        }, r.controller.diagnosticsDetails());
        r.controller.back();
        await r.h.clock.advance(0);

        const settings = new FakeSettings(r.h.fake);
        settings.overrides.set(BITRATE_KEY, 4000);
        r.h.fake.streamPlaylist = PLAYLIST_REPLY(DEFINE_PLAYLIST);
        const scope = collector.beginPlaybackSession();
        await playHls(r);
        const view = last(r.views);
        assert.ok(view.phase === "error" && view.error.kind === "playback_failed");
        assert.equal(only(bodies(r.h, "/start").slice(-1)).bandwidth_cap_kbps, 4000);
        const trace = r.controller.incidentTrace();
        assert.ok(trace !== undefined && trace.seq !== firstTrace.seq, "a new attempt has its own trace");
        assert.equal(trace.plan?.delivery, "server_transcode_hls");
        assert.equal(trace.settings?.capKbps, 4000);
        assert.equal(trace.opened, false, "AVPlay never opened the failed attempt");
        assert.equal(trace.shown, false);
        assert.equal(trace.lastAvplay, undefined, "no AVPlay code is invented");

        const record = collector.recordPlaybackIncident(scope, trace, view.error);
        assert.ok(record !== undefined);
        const incident = record.incident;
        assert.equal(incident.out, "failed");
        assert.equal(incident.op, "hls_playlist");
        assert.equal(incident.rec.r, "none");
        assert.equal(incident.stage, "playlist_check");
        assert.equal(incident.code, "hls_playlist_unreadable");
        assert.equal(incident.done, "media_token");
        assert.equal(incident.open, false);
        assert.equal(incident.http, undefined);
        assert.equal(incident.av, undefined);
        assert.ok(incident.pl !== "not_reached");
        assert.equal(incident.pl.dl, "server_transcode_hls");
        assert.equal(incident.pl.pr, "hls");
        assert.ok(incident.set !== "not_reached");
        assert.equal(incident.set.cap, 4000);
        assert.equal(incident.req.pos, 12);
        const serialized = JSON.stringify(record.snapshot);
        assert.ok(!serialized.includes("Direct play"), serialized);
        assert.ok(!serialized.includes("Original HTTP"), serialized);
        assert.ok(incidentAutoEligible(incident));
        r.controller.destroy();
    } finally {
        warnings.mock.restore();
    }
});

test("a playback start refused with session_expired reports the start decision without an invented HTTP status or AVPlay state (#868)", async () => {
    const r = await rig();
    r.server.next.push({ terminal: "session_expired", retryable: true });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.error.kind === "terminal");
    const trace = r.controller.incidentTrace();
    assert.ok(trace !== undefined);
    assert.equal(trace.decision, "adaptation_unavailable");
    assert.equal(trace.http, undefined, "the terminal reason supplies no HTTP status");
    assert.equal(trace.opened, false);
    assert.equal(trace.plan, undefined);
    const incident = playbackIncident(trace, view.error);
    assert.ok(incident !== undefined);
    assert.equal(incident.op, "start_playback");
    assert.equal(incident.stage, "start");
    assert.equal(incident.done, "settings");
    assert.equal(incident.code, "session_expired");
    assert.equal(incident.dec, "adaptation_unavailable");
    assert.equal(incident.rt, true);
    assert.equal(incident.http, undefined);
    assert.equal(incident.open, false);
    assert.equal(incident.pl, "not_reached");
    assert.deepEqual(incident.rec, { n: 0, c: 0, r: "none" });
    r.controller.destroy();
});

test("a replacement that fails before its playhead advances keeps the original incident", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare("UnknownError");
    await r.h.clock.advance(0);
    await finishReplacement(r);
    r.avplay.tick(r.avplay.positionMs);
    assert.equal(r.controller.incidentTrace()?.shown, false);
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    const trace = r.controller.incidentTrace();
    assert.equal(trace?.first?.code, "prepareAsync:UnknownError");
    assert.equal(trace?.recovered, false);
    assert.equal(trace?.chain, 0);
    r.controller.destroy();
});

test("a Dolby Vision profile keeps the source range in the serialized incident", async () => {
    const r = await rig();
    r.server.next.push({ dolbyVisionProfile: 8 });
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const trace = r.controller.incidentTrace();
    assert.ok(trace?.plan);
    const plan = playbackIncident(trace, { kind: "playback_failed" })?.pl;
    assert.ok(plan && plan !== "not_reached");
    assert.equal(plan.dr, "dolby_vision");
    r.controller.destroy();
});

test("an AVPlay prepare failure that a fallback route recovers keeps its first code and never files automatically", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare("UnknownError");
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(r.controller.incidentTrace()?.recovered, false);
    r.controller.seekToSeconds(24);
    r.avplay.tick(23500);
    assert.equal(r.controller.incidentTrace()?.recovered, false, "a forward callback during an unpaused seek is not recovery");
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.tick(24000);
    assert.equal(r.controller.incidentTrace()?.recovered, false, "landing at the seek target is not playback progress");
    r.controller.setPaused(true);
    r.controller.seekToSeconds(30);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.tick(30000);
    assert.equal(r.controller.incidentTrace()?.recovered, false, "a paused seek is not playback progress");
    r.controller.setPaused(false);
    r.avplay.tick(30000);
    assert.equal(r.controller.incidentTrace()?.recovered, false, "the seek target alone is not progress");
    r.avplay.tick(r.avplay.positionMs + 1000);
    const trace = r.controller.incidentTrace();
    assert.ok(trace !== undefined);
    assert.equal(trace.recovered, true);
    assert.deepEqual(trace.first, { stage: "avplay_prepare", code: "prepareAsync:UnknownError", buffering: false });
    const incident = playbackIncident(trace);
    assert.ok(incident !== undefined);
    assert.equal(incident.out, "recovered");
    assert.equal(incident.code, "prepareAsync:UnknownError");
    assert.deepEqual(incident.rec, { n: 1, c: 0, r: "recovered" });
    assert.equal(incidentAutoEligible(incident), false);
    r.controller.destroy();
});

test("AVPlay prepare failures that exhaust every route report first and last codes and a terminal outcome", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    for (let failure = 0; failure < 4; failure++) {
        r.avplay.finishPrepare("UnknownError");
        await r.h.clock.advance(0);
    }
    const view = last(r.views);
    assert.ok(view.phase === "error");
    const trace = r.controller.incidentTrace();
    assert.ok(trace !== undefined);
    const incident = playbackIncident(trace, view.error);
    assert.ok(incident !== undefined);
    assert.equal(incident.out, "failed");
    assert.equal(incident.kind, "playback_failed");
    assert.equal(incident.stage, "avplay_prepare");
    assert.equal(incident.code, "prepareAsync:UnknownError");
    assert.equal(incident.fc, "prepareAsync:UnknownError");
    assert.deepEqual(incident.av, { f: "prepareAsync:UnknownError", l: "prepareAsync:UnknownError" });
    assert.equal(incident.open, true);
    assert.deepEqual(incident.rec, { n: 3, c: 0, r: "exhausted" });
    assert.ok(incident.t.includes("avplay_prepare:fallback:prepareAsync:UnknownError"), JSON.stringify(incident.t));
    assert.ok(incidentAutoEligible(incident));
    r.controller.destroy();
});

test("a progress 404 names the missing session as the first failure, and a later failure in the same attempt opens its own chain (#873)", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(20000);
    r.server.sessions.delete(id);
    await r.h.clock.advance(10000);
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "one replacement start");
    const pending = r.controller.incidentTrace();
    assert.ok(pending !== undefined);
    assert.deepEqual(pending.first, { stage: "progress", code: "http_404", buffering: false }, "captured before the replacement start");
    assert.equal(pending.http, undefined, "the 404 is the cause, not a final status");
    assert.equal(pending.reconnects, 1);
    await finishReplacement(r);

    assert.equal(r.controller.incidentTrace()?.recovered, false);
    r.avplay.tick(r.avplay.positionMs + 1000);
    const recovered = r.controller.incidentTrace();
    assert.ok(recovered !== undefined && recovered.recovered);
    const first = playbackIncident(recovered);
    assert.ok(first !== undefined);
    assert.deepEqual([first.out, first.op, first.stage, first.code, first.http], ["recovered", "progress_report", "progress", "http_404", undefined]);
    assert.deepEqual(first.rec, { n: 0, c: 1, r: "recovered" });
    assert.ok(first.t.includes("progress:fallback:http_404"), JSON.stringify(first.t));
    r.avplay.tick(40000);
    await r.h.clock.advance(10000);
    assert.equal(r.controller.incidentTrace(), recovered, "the recovered chain stays frozen while playback continues");

    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await r.h.clock.advance(0);
    for (let failure = 0; failure < 3; failure++) {
        r.avplay.finishPrepare("UnknownError");
        await r.h.clock.advance(0);
    }
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.error.kind === "playback_failed");
    const later = r.controller.incidentTrace();
    assert.ok(later !== undefined);
    assert.equal(later.seq, recovered.seq, "the same playback attempt");
    assert.equal(later.chain, recovered.chain + 1, "an independent failure has its own identity");
    const second = playbackIncident(later, view.error);
    assert.ok(second !== undefined);
    assert.deepEqual([second.out, second.op, second.stage, second.code, second.http], ["failed", "avplay", "playing", "PLAYER_ERROR_NOT_SUPPORTED_FORMAT", undefined]);
    assert.deepEqual(second.rec, { n: 3, c: 0, r: "exhausted" });
    assert.deepEqual(second.av, { f: "PLAYER_ERROR_NOT_SUPPORTED_FORMAT", l: "prepareAsync:UnknownError" });
    assert.ok(!second.t.some(step => step.startsWith("progress:")), JSON.stringify(second.t));
    assert.ok(incidentAutoEligible(second));
    assert.deepEqual(playbackIncident(recovered), first, "the earlier chain's incident is unchanged");
    r.controller.destroy();
});

test("a progress 404 after an earlier recovery counts its replacement in the new chain (#873)", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare("UnknownError");
    await r.h.clock.advance(0);
    await finishReplacement(r);
    assert.equal(r.controller.incidentTrace()?.recovered, false);
    r.avplay.tick(r.avplay.positionMs + 1000);
    const recovered = r.controller.incidentTrace();
    assert.ok(recovered !== undefined && recovered.recovered);
    assert.equal(recovered.chain, 0);
    const id = sessionIds(r.server).pop();
    assert.ok(id !== undefined);
    r.avplay.tick(20000);
    r.server.sessions.delete(id);
    await r.h.clock.advance(10000);
    await r.h.clock.advance(0);
    const pending = r.controller.incidentTrace();
    assert.ok(pending !== undefined);
    assert.equal(pending.chain, 1);
    assert.deepEqual(pending.first, { stage: "progress", code: "http_404", buffering: false });
    assert.equal(pending.reconnects, 1, "opening the chain does not erase its first replacement");
    await finishReplacement(r);
    assert.equal(r.controller.incidentTrace()?.recovered, false);
    r.avplay.tick(r.avplay.positionMs + 1000);
    const trace = r.controller.incidentTrace();
    assert.ok(trace !== undefined);
    assert.deepEqual(playbackIncident(trace)?.rec, { n: 0, c: 1, r: "recovered" });
    r.controller.destroy();
});

test("a replacement start refused after a progress 404 records the observed HTTP status and exhausted reconnect (#873, #923)", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(20000);
    r.h.fake.script("/playback/start", problem(400, "validation_failed", "Rejected"));
    r.server.sessions.delete(id);
    await r.h.clock.advance(10000);
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "one replacement start");
    const view = last(r.views);
    assert.ok(view.phase === "error");
    assert.deepEqual(view.error, { kind: "network" });
    const trace = r.controller.incidentTrace();
    assert.ok(trace !== undefined && trace.exhausted);
    const incident = playbackIncident(trace, view.error);
    assert.ok(incident !== undefined);
    assert.deepEqual([incident.op, incident.stage, incident.code, incident.fs, incident.fc, incident.http], ["progress_report", "progress", "http_404", "reconnect", "http_400", 400]);
    assert.deepEqual(incident.rec, { n: 0, c: 1, r: "exhausted" });
    assert.ok(incidentAutoEligible(incident), "observed HTTP 400 on exhausted reconnect is auto-eligible");
    r.controller.destroy();
});

async function exhaustReconnect(r: Rig, maxSeconds = 400): Promise<Extract<PlaybackView, { phase: "error" }>> {
    for (let waited = 0; waited < maxSeconds && last(r.views).phase !== "error"; waited++) {
        await r.h.clock.advance(1000);
    }
    const view = last(r.views);
    assert.equal(view.phase, "error", `expected reconnect exhaustion error, got ${view.phase}`);
    if (view.phase !== "error") throw new Error("unreachable");
    return view;
}

test("exhausting reconnect replans on HTTP 503, 429, or 409 replan_in_progress records fs reconnect, HTTP status, and stays on Connection lost (#923)", async () => {
    for (const [status, reply] of [
        [503, { status: 503, body: {} }],
        [429, problem(429, "rate_limited", "Rate limited")],
        [409, problem(409, "replan_in_progress", "Replan in progress")],
    ] as const) {
        const r = await rig();
        const id = await playMovie(r);
        r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 12 }, () => reply));
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        const view = await exhaustReconnect(r);
        assert.deepEqual(view.error, { kind: "network" }, `HTTP ${status} keeps Connection lost on screen`);
        const trace = r.controller.incidentTrace();
        assert.ok(trace !== undefined && trace.exhausted);
        const incident = playbackIncident(trace, view.error);
        assert.ok(incident !== undefined);
        assert.deepEqual([incident.fs, incident.http, incident.fc, incident.rec.r], ["reconnect", status, `http_${status}`, "exhausted"]);
        assert.equal(incidentAutoEligible(incident), true, `HTTP ${status} reconnect exhaustion is auto-eligible`);
        r.controller.destroy();
    }
});

test("exhausting reconnect replans on client timeout records no_response in diagnostics while keeping Connection lost on screen (#923)", async () => {
    const r = await rig();
    const id = await playMovie(r);
    for (let i = 0; i < 12; i++) r.h.fake.hold(`/playback/${id}/replan`);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    const view = await exhaustReconnect(r);
    assert.deepEqual(view.error, { kind: "network" });
    const trace = r.controller.incidentTrace();
    assert.ok(trace !== undefined && trace.exhausted);
    const incident = playbackIncident(trace, view.error);
    assert.ok(incident !== undefined);
    assert.deepEqual([incident.fs, incident.http, incident.fc, incident.rec.r], ["reconnect", undefined, "no_response", "exhausted"]);
    assert.equal(incidentAutoEligible(incident), false);
    r.controller.destroy();
});

test("exhausting reconnect replans on pure network drops records fs reconnect, network_unreachable, and stays manual (#923)", async () => {
    const r = await rig();
    const id = await playMovie(r);
    for (let i = 0; i < 12; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    const view = await exhaustReconnect(r);
    assert.deepEqual(view.error, { kind: "network" });
    const trace = r.controller.incidentTrace();
    assert.ok(trace !== undefined && trace.exhausted);
    const incident = playbackIncident(trace, view.error);
    assert.ok(incident !== undefined);
    assert.deepEqual([incident.fs, incident.http, incident.fc, incident.rec.r], ["reconnect", undefined, "network_unreachable", "exhausted"]);
    assert.equal(incidentAutoEligible(incident), false);
    r.controller.destroy();
});

test("mixed reconnect failures clear stale HTTP statuses so only the final failing attempt governs http, fc, and auto-eligibility (#923)", async () => {
    {
        const r = await rig();
        const id = await playMovie(r);
        r.h.fake.script(`/playback/${id}/replan`, problem(404, "not_found", "Session gone"));
        for (let i = 0; i < 12; i++) r.h.fake.dropNextAnswer("/playback/start");
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        const view = await exhaustReconnect(r);
        assert.deepEqual(view.error, { kind: "network" });
        const trace = r.controller.incidentTrace();
        assert.ok(trace !== undefined && trace.exhausted);
        const incident = playbackIncident(trace, view.error);
        assert.ok(incident !== undefined);
        assert.deepEqual([incident.fs, incident.http, incident.fc, incident.rec.r], ["reconnect", undefined, "network_unreachable", "exhausted"]);
        assert.equal(incidentAutoEligible(incident), false);
        assert.ok(incident.t.includes("reconnect:fallback:http_404"), JSON.stringify(incident.t));
        r.controller.destroy();
    }
    {
        const r = await rig();
        const id = await playMovie(r);
        r.h.fake.script(`/playback/${id}/replan`, { status: 503, body: {} });
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await r.h.clock.advance(1000);
        assert.equal(bodies(r.h, "/replan").length, 1, "first attempt answered 503");
        for (let i = 0; i < 11; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
        const view = await exhaustReconnect(r);
        assert.deepEqual(view.error, { kind: "network" });
        const trace = r.controller.incidentTrace();
        assert.ok(trace !== undefined && trace.exhausted);
        const incident = playbackIncident(trace, view.error);
        assert.ok(incident !== undefined);
        assert.deepEqual([incident.fs, incident.http, incident.fc, incident.rec.r], ["reconnect", undefined, "network_unreachable", "exhausted"]);
        assert.equal(incidentAutoEligible(incident), false);
        assert.ok(incident.t.includes("reconnect:retry:http_503"), JSON.stringify(incident.t));
        assert.ok(incident.t.includes("playing:fallback:PLAYER_ERROR_CONNECTION_FAILED"), JSON.stringify(incident.t));
        r.controller.destroy();
    }
});

test("exhausting replacement start on HTTP 502 vs timeout sets fs reconnect, final code, and auto-eligibility without changing screen error (#923)", async () => {
    {
        const r = await rig();
        const id = await playMovie(r);
        r.h.fake.script(`/playback/${id}/replan`, problem(404, "not_found", "Session gone"));
        r.h.fake.script("/playback/start", ...Array.from({ length: 12 }, () => ({ status: 502, body: {} })));
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        const view = await exhaustReconnect(r);
        assert.deepEqual(view.error, { kind: "network" });
        const trace = r.controller.incidentTrace();
        assert.ok(trace !== undefined && trace.exhausted);
        const incident = playbackIncident(trace, view.error);
        assert.ok(incident !== undefined);
        assert.deepEqual([incident.fs, incident.http, incident.fc, incident.rec.r], ["reconnect", 502, "http_502", "exhausted"]);
        assert.equal(incidentAutoEligible(incident), true);
        r.controller.destroy();
    }
    {
        const r = await rig();
        const id = await playMovie(r);
        r.h.fake.script(`/playback/${id}/replan`, problem(404, "not_found", "Session gone"));
        for (let i = 0; i < 12; i++) r.h.fake.hold("/playback/start");
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        const view = await exhaustReconnect(r);
        assert.deepEqual(view.error, { kind: "network" });
        const trace = r.controller.incidentTrace();
        assert.ok(trace !== undefined && trace.exhausted);
        const incident = playbackIncident(trace, view.error);
        assert.ok(incident !== undefined);
        assert.deepEqual([incident.fs, incident.http, incident.fc, incident.rec.r], ["reconnect", undefined, "no_response", "exhausted"]);
        assert.equal(incidentAutoEligible(incident), false);
        r.controller.destroy();
    }
});

test("a loss within 30 s of an attempt-12 recovery gives up immediately in stage reconnect without stale HTTP (#923)", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 11 }, () => ({ status: 503, body: {} })));
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    for (let waited = 0; waited < 200 && r.avplay.urls.length < 2; waited++) {
        await r.h.clock.advance(1000);
    }
    assert.equal(r.avplay.urls.length, 2, "12th reconnect replan succeeded");
    await finishReplacement(r);
    r.avplay.tick(r.avplay.positionMs + 1000);
    assert.equal(r.controller.incidentTrace()?.recovered, true);

    await r.h.clock.advance(5000);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    const view = last(r.views);
    assert.ok(view.phase === "error");
    assert.deepEqual(view.error, { kind: "network" });
    const trace = r.controller.incidentTrace();
    assert.ok(trace !== undefined && trace.exhausted);
    const incident = playbackIncident(trace, view.error);
    assert.ok(incident !== undefined);
    assert.deepEqual([incident.fs, incident.http, incident.fc, incident.rec.r], ["reconnect", undefined, "network_unreachable", "exhausted"]);
    assert.equal(incidentAutoEligible(incident), false);
    r.controller.destroy();
});

test("terminal unanswered failure_recovery replan records HTTP 503 and timeout diagnostics through noteTransportUnanswered (#923)", async () => {
    for (const [mode, setup] of [
        ["http_503", (r: Rig, id: string) => r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 3 }, () => ({ status: 503, body: {} })))],
        ["timeout", (r: Rig, id: string) => { for (let i = 0; i < 3; i++) r.h.fake.hold(`/playback/${id}/replan`); }],
    ] as const) {
        const r = await rig();
        const id = await playMovie(r);
        r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 11 }, () => ({ status: 503, body: {} })));
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        for (let waited = 0; waited < 200 && r.avplay.urls.length < 2; waited++) {
            await r.h.clock.advance(1000);
        }
        assert.equal(r.avplay.urls.length, 2, `${mode}: 12th reconnect replan succeeded`);
        setup(r, id);
        r.avplay.finishPrepare("NotSupportedError");
        const view = await exhaustReconnect(r, 120);
        assert.deepEqual(view.error, { kind: "network" });
        const trace = r.controller.incidentTrace();
        assert.ok(trace !== undefined && trace.exhausted);
        const incident = playbackIncident(trace, view.error);
        assert.ok(incident !== undefined);
        const expectedHttp = mode === "http_503" ? 503 : undefined;
        const expectedFc = mode === "http_503" ? "http_503" : "no_response";
        assert.deepEqual([incident.fs, incident.http, incident.fc, incident.rec.r], ["reconnect", expectedHttp, expectedFc, "exhausted"]);
        assert.equal(incidentAutoEligible(incident), mode === "http_503");
        r.controller.destroy();
    }
});

test("a plan refused before adoption still describes the failed start (#873)", async () => {
    const r = await rig();
    r.h.fake.script("/watch/movie-1?file_id=42", problem(404, "not_found", "Unavailable"));
    r.controller.play({ ...MOVIE, subtitle: { kind: "auto" } });
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.error.kind === "terminal" && view.error.reason === "subtitle_selection_unavailable", JSON.stringify(view));
    const trace = r.controller.incidentTrace();
    assert.ok(trace !== undefined);
    assert.ok(trace.plan !== undefined, "the received plan is recorded before the preference read");
    const incident = playbackIncident(trace, view.error);
    assert.ok(incident !== undefined && incident.pl !== "not_reached");
    assert.deepEqual([incident.out, incident.stage, incident.done], ["refused", "subtitles", "start"]);
    assert.equal(incident.pl.pos, 12);
    r.controller.destroy();
});

test("an unavailable HDR probe reaches the incident apart from an observed SDR answer and declares SDR either way (#873)", async () => {
    for (const [scope, expected] of [[{ webapis: {} }, "unavailable"], [hdrPanel(false), { hdr10: false, hlg: false, dolbyVision: false }]] as const) {
        const r = await rig("p-owner", undefined, scope);
        r.server.next.push({ terminal: "session_expired", retryable: true });
        r.controller.play(MOVIE);
        await r.h.clock.advance(0);
        assert.deepEqual(r.controller.incidentTrace()?.hdrPanel, expected);
        const start = only(bodies(r.h, "/playback/start"));
        assert.deepEqual(start.client_capabilities, clientCapabilities());
        r.controller.destroy();
    }
});

test("Up Next deduplicates AVPlay setDisplayRect across manual, auto, and credits ticks (#759)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");

    // Auto prompt across 10 periodic ticks.
    const autoBefore = r.avplay.displayRects.length;
    r.avplay.tick((view.durationSeconds! - 20) * 1000);
    await r.h.clock.advance(0);
    assert.ok(last(r.views).phase === "playing");
    for (let s = 19; s >= 10; s--) {
        r.avplay.tick((view.durationSeconds! - s) * 1000);
        await r.h.clock.advance(0);
    }
    assert.deepEqual(r.avplay.displayRects.slice(autoBefore), [[1352, 88, 480, 270]]);
    r.controller.cancelAutoplay();
    assert.deepEqual(r.avplay.displayRects.slice(autoBefore), [[1352, 88, 480, 270], [0, 0, 1920, 1080]]);
    for (let s = 9; s >= 5; s--) {
        r.avplay.tick((view.durationSeconds! - s) * 1000);
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.displayRects.length, autoBefore + 2);

    // Manual showUpNext across 10 periodic ticks before dismiss.
    const manualBefore = r.avplay.displayRects.length;
    r.avplay.tick(60_000);
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    for (let tick = 1; tick <= 10; tick++) {
        r.avplay.tick(60_000 + tick * 1000);
        await r.h.clock.advance(0);
    }
    assert.deepEqual(r.avplay.displayRects.slice(manualBefore), [[1352, 88, 480, 270]]);
    r.controller.cancelAutoplay();
    assert.deepEqual(r.avplay.displayRects.slice(manualBefore), [[1352, 88, 480, 270], [0, 0, 1920, 1080]]);

    // Credits Skip reaching EOF (through outside then inside prompt window) keeps setDisplayRect deduplicated.
    const creditsBefore = r.avplay.displayRects.length;
    r.controller.skipCredits(view.durationSeconds!);
    await r.h.clock.advance(0);
    const creditsView = last(r.views);
    assert.ok(creditsView.phase === "playing" && creditsView.upNext !== undefined);
    for (let tick = 1; tick <= 5; tick++) {
        r.avplay.tick((view.durationSeconds! - 45 + tick) * 1000);
        await r.h.clock.advance(0);
    }
    for (let tick = 1; tick <= 5; tick++) {
        r.avplay.tick((view.durationSeconds! - 15 + tick) * 1000);
        await r.h.clock.advance(0);
    }
    assert.deepEqual(r.avplay.displayRects.slice(creditsBefore), [[1352, 88, 480, 270]]);
    r.controller.destroy();
});

test("setDisplayRect failure leaves rectPending set and retries until succeeded (#759)", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    const original = r.avplay.setDisplayRect.bind(r.avplay);
    let failures = 2;
    r.avplay.setDisplayRect = (x: number, y: number, w: number, h: number): void => {
        if (failures > 0) {
            failures--;
            throw new Error("seekTo in progress");
        }
        original(x, y, w, h);
    };
    const before = r.avplay.displayRects.length;
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.displayRects.length, before, "first attempt threw");
    r.avplay.tick(2000);
    await r.h.clock.advance(0);
    assert.equal(r.avplay.displayRects.length, before, "second attempt threw and stayed pending");
    r.avplay.tick(3000);
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.displayRects.slice(before), [[1352, 88, 480, 270]], "third attempt succeeded");
    for (let t = 4; t <= 8; t++) {
        r.avplay.tick(t * 1000);
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.displayRects.length, before + 1, "subsequent ticks deduplicated after recovery");
    r.controller.destroy();
});

test("Up Next dismissal during an in-window seekTo flushes full-screen rect on both settled(true) and settled(false) (#759)", async () => {
    const r = await autoplayRig(true);
    r.settings.overrides.delete("playback.auto_play_next");
    r.settings.profile().set("playback.auto_play_next", true);
    await playMovie(r, EPISODE);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    r.avplay.tick((view.durationSeconds! - 20) * 1000);
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.displayRects.at(-1), [1352, 88, 480, 270]);

    // Dismissing Up Next while seekTo is in flight throws in FakeAVPlay and must retry [0, 0, 1920, 1080] once seekTo settles inside the prompt window.
    const beforeSuccessSettle = r.avplay.displayRects.length;
    r.controller.seekToSeconds(view.durationSeconds! - 10);
    r.controller.cancelAutoplay();
    assert.equal(r.avplay.displayRects.length, beforeSuccessSettle);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.displayRects.slice(beforeSuccessSettle), [[0, 0, 1920, 1080]]);

    // Same retry when paused and seekTo fails -> settled(false).
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.displayRects.at(-1), [1352, 88, 480, 270]);
    r.controller.togglePause();
    const beforeFailSettle = r.avplay.displayRects.length;
    r.controller.seekToSeconds(view.durationSeconds! - 5);
    r.controller.cancelAutoplay();
    assert.equal(r.avplay.displayRects.length, beforeFailSettle);
    r.avplay.finishSeek("InvalidStateError");
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.displayRects.slice(beforeFailSettle), [[0, 0, 1920, 1080]]);
    r.controller.destroy();
});

test("setDisplayRect throwing during open() does not fail playback and retries via rectPending (#759)", async () => {
    const r = await autoplayRig(true);
    const original = r.avplay.setDisplayRect.bind(r.avplay);
    let throwInOpen = true;
    r.avplay.setDisplayRect = (x: number, y: number, w: number, h: number): void => {
        if (throwInOpen) {
            throwInOpen = false;
            throw new Error("transient IDLE refusal");
        }
        original(x, y, w, h);
    };
    r.controller.play(EPISODE);
    await r.h.clock.advance(0);
    assert.equal(r.avplay.displayRects.length, 0);
    assert.equal(r.avplay.urls.length, 1, "did not abort open() or fall back to recovery");
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    while (r.avplay.calls.at(-1)?.startsWith("seekTo")) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.deepEqual(r.avplay.displayRects, [[0, 0, 1920, 1080]], "rectPending retried cleanly on playback start");
    r.controller.destroy();
});

test("suspendedReady resume reapplies displayRect and restoreAsync blocks showUpNext setDisplayRect until finished (#759)", async () => {
    const r = await autoplayRig(true);
    r.controller.play(EPISODE);
    await r.h.clock.advance(0);
    const beforeOpen = r.avplay.displayRects.length;
    assert.deepEqual(r.avplay.displayRects.slice(0, beforeOpen), [[0, 0, 1920, 1080]]);

    // Suspend while prepareAsync completes hidden -> suspendedReady branch on restore must re-apply full-screen displayRect.
    r.controller.suspend();
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    while (r.avplay.calls.at(-1)?.startsWith("seekTo")) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    r.controller.restore();
    await r.h.clock.advance(0);
    const afterSuspendedReady = r.avplay.displayRects.slice(beforeOpen);
    assert.deepEqual(afterSuspendedReady, [[0, 0, 1920, 1080]]);

    // While warm restoreAsync is in flight, showUpNext() is rejected and setDisplayRect is not touched until finishRestore().
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    const beforeRestore = r.avplay.displayRects.length;
    r.controller.showUpNext();
    assert.equal(r.avplay.displayRects.length, beforeRestore, "no setDisplayRect while restoreAsync is pending");
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.displayRects.slice(beforeRestore), [[0, 0, 1920, 1080]]);
    r.controller.destroy();
});

test("Up Next LTR/RTL language flip updates setDisplayRect once per direction (#759)", async () => {
    registerSourceCatalogs();
    const r = await autoplayRig(true);
    try {
        setAppLanguage("en");
        await playMovie(r, EPISODE);
        const before = r.avplay.displayRects.length;
        r.controller.showUpNext();
        await r.h.clock.advance(0);
        setAppLanguage("ar");
        r.controller.refreshView();
        r.controller.refreshView();
        r.avplay.tick(2000);
        setAppLanguage("en");
        r.controller.refreshView();
        r.controller.refreshView();
        assert.deepEqual(r.avplay.displayRects.slice(before), [
            [1352, 88, 480, 270],
            [88, 88, 480, 270],
            [1352, 88, 480, 270],
        ]);
    } finally {
        setAppLanguage("en");
        r.controller.destroy();
    }
});

test("fresh transport open() and warmRestore() reset setDisplayRect deduplication (#759)", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    const beforeOpen = r.avplay.displayRects.length;
    assert.deepEqual(r.avplay.displayRects.slice(0, beforeOpen), [[0, 0, 1920, 1080]]);
    // Reconnect reopens AVPlay while still fullscreen -> open() still re-applies the rect.
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(r.avplay.urls.length, 2);
    assert.deepEqual(r.avplay.displayRects.slice(beforeOpen), [[0, 0, 1920, 1080]]);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls.at(-1)?.startsWith("seekTo")) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }

    // suspend() cancels any open prompt, then warmRestore() resets appliedRect and reapplies full-screen before re-opening Up Next.
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    const beforeRestore = r.avplay.displayRects.length;
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.displayRects.slice(beforeRestore), [[0, 0, 1920, 1080]]);
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    r.avplay.tick(61_000);
    r.avplay.tick(62_000);
    assert.deepEqual(r.avplay.displayRects.slice(beforeRestore), [
        [0, 0, 1920, 1080],
        [1352, 88, 480, 270],
    ]);
    r.controller.destroy();
});

test("persistent setDisplayRect failure in prepared() routes to recovery instead of reporting playing (#759)", async () => {
    const r = await autoplayRig(true);
    r.avplay.setDisplayRect = (): void => {
        throw new Error("InvalidStateError");
    };
    r.controller.play(EPISODE);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    while (r.avplay.calls.at(-1)?.startsWith("seekTo")) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    const view = last(r.views);
    assert.notEqual(view.phase, "playing");
    assert.equal(view.phase, "loading");
    assert.equal(r.avplay.displayRects.length, 0);
    const replan = only(bodies(r.h, "/replan"));
    assert.equal(replan.operation, "failure_recovery");
    assert.deepEqual(replan.failure, { classification: "avplay_play_failed" });
    r.controller.destroy();
});

test("EOF credits skip accepted while restoreAsync is pending publishes Up Next on finishRestore() while paused (#759)", async () => {
    const r = await creditsAutoplayRig(true, false);
    await playMovie(r, EPISODE);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.controller.setPaused(true);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    const beforeRestore = r.avplay.displayRects.length;
    const seeksBefore = r.avplay.calls.filter(call => call.startsWith("seekTo")).length;

    r.controller.skipCredits(7200);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo")).length, seeksBefore, "credits skip does not seek to EOF while restoring");
    assert.equal(r.avplay.displayRects.length, beforeRestore, "no setDisplayRect while restoreAsync is pending");
    assert.equal(last(r.views).phase, "loading");

    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    const restored = last(r.views);
    assert.equal(restored.phase, "paused");
    assert.equal(restored.upNext?.countdown, 10);
    assert.deepEqual(r.avplay.displayRects.slice(beforeRestore), [[1352, 88, 480, 270]]);
    r.controller.destroy();
});

test("deferred discovery resolving during restoreAsync withholds Up Next and preview rect until finishRestore() (#759)", async () => {
    const r = await autoplayRig(true);
    const episodePart = "/catalog/series/series%3As1/seasons?image_size=small";
    const deckPart = "/home/sections?image_size=small";
    const held = await playMovieWith(r, EPISODE, () => ({
        episode: r.h.fake.hold(episodePart),
        deck: r.h.fake.hold(deckPart),
    }));
    r.avplay.tick(7180_000);
    await r.h.clock.advance(0);
    r.controller.setPaused(true);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    const beforeRestore = r.avplay.displayRects.length;

    held.episode.release();
    held.deck.release();
    await r.h.clock.advance(0);
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "loading");
    assert.equal(r.avplay.displayRects.length, beforeRestore, "deferred discovery does not call setDisplayRect while restoreAsync is pending");

    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    const restored = last(r.views);
    assert.equal(restored.phase, "paused");
    assert.equal(restored.upNext?.next?.contentId, "episode:s1e13");
    assert.deepEqual(r.avplay.displayRects.slice(beforeRestore), [[1352, 88, 480, 270]]);
    r.controller.destroy();
});

for (const hidden of [false, true]) test(`a film prepared ${hidden ? "while the app is hidden" : "in the foreground"} offers On Deck and reports that it played`, async () => {
    const r = await filmRig();
    r.controller.play(filmRequest);
    await r.h.clock.advance(0);
    if (hidden) r.controller.suspend();
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    if (hidden) {
        assert.equal(sectionReads(r), 0, "nothing is looked up while the app is hidden");
        r.controller.restore();
        await r.h.clock.advance(0);
    }
    r.avplay.tick(20000);
    r.avplay.tick(21000);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.equal(view.phase === "playing" && view.episodes, true, "Show Up Next is offered from the start");
    assert.equal(sectionReads(r), 1);
    const trace = r.controller.incidentTrace();
    assert.deepEqual([trace?.stage, trace?.done, trace?.shown], ["playing", "playing", true]);
    r.controller.destroy();
});

test("transient setDisplayRect refusal during suspendedReady resume keeps playing and retries via rectPending (#759)", async () => {
    const r = await autoplayRig(true);
    r.controller.play(EPISODE);
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    while (r.avplay.calls.at(-1)?.startsWith("seekTo")) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }

    const original = r.avplay.setDisplayRect.bind(r.avplay);
    let throwOnce = true;
    r.avplay.setDisplayRect = (x: number, y: number, w: number, h: number): void => {
        if (throwOnce) {
            throwOnce = false;
            throw new Error("transient READY refusal");
        }
        original(x, y, w, h);
    };

    // Up Next's lookup also redraws the picture, so it waits here: the retry under test is the next tick's.
    r.h.fake.hold("/settings/values/effective?keys=playback.auto_play_next", true);
    const urlsBefore = r.avplay.urls.length;
    const rectsBefore = r.avplay.displayRects.length;
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "playing");
    assert.equal(r.avplay.urls.length, urlsBefore);
    assert.equal(r.avplay.displayRects.length, rectsBefore);

    r.avplay.tick(1000);
    assert.deepEqual(r.avplay.displayRects.slice(rectsBefore), [[0, 0, 1920, 1080]]);
    r.controller.destroy();
});

test("every request from a connected session names Auger and the app version the playback context reports (#1063)", async () => {
    const h = await connected({ clock: new ManualClock(), clientVersion: "0.26.3" });
    await signIn(h);
    const owner = (await h.core.profiles.list()).find((profile) => profile.id === "p-owner");
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    new FakePlayback(h.fake);
    const controller = new PlaybackController({
        session: h.core.session,
        avplay: new FakeAVPlay(),
        clock: h.clock,
        randomBytes: (bytes) => bytes.fill(1),
        device: { model: "QN55Q60AAFXZA", appVersion: "0.26.3" },
        exits: { onBack: () => {}, onEnd: () => {}, onError: () => {} },
    });
    controller.play(MOVIE);
    await h.clock.advance(0);
    const start = only(h.fake.requests.filter((request) => request.path === "/playback/start"));
    assert.match(JSON.stringify(start.body?.client_playback_context), /"app_version":"0\.26\.3"/);
    assert.ok(h.fake.requests.some((request) => request.path === "/system/info"), "discovery is covered");
    for (const request of h.fake.requests) {
        assert.equal(request.headers["x-silo-client"], "Auger", `${request.method} ${request.path}`);
        assert.equal(request.headers["x-silo-client-version"], "0.26.3", `${request.method} ${request.path}`);
    }
    controller.destroy();
});

test("avplay_seek gets a dedicated 15s startup budget after a slow prepareAsync (#1089)", async () => {
    // Case 1: prepareAsync takes 14s, then seekTo succeeds at 14.999s (28.999s total) without timing out.
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(14000);
    assert.equal(bodies(r.h, "/replan").length, 0);

    r.avplay.finishPrepare();
    await r.h.clock.advance(14999);
    assert.equal(bodies(r.h, "/replan").length, 0, "avplay_seek gets its own 15s budget after prepareAsync finishes");

    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(last(r.views).phase, "playing");
    assert.equal(bodies(r.h, "/replan").length, 0);
    r.controller.destroy();

    // Case 2: prepareAsync takes 14s, then avplay_seek times out at exactly 15s (29s total).
    const r2 = await rig();
    r2.controller.play(MOVIE);
    await r2.h.clock.advance(14000);
    r2.avplay.finishPrepare();
    r2.server.next.push({ terminal: "adaptation_unavailable" });
    await r2.h.clock.advance(14999);
    assert.equal(bodies(r2.h, "/replan").length, 0);
    await r2.h.clock.advance(1);
    assert.deepEqual(only(bodies(r2.h, "/replan")).failure, { classification: "avplay_startup_timeout" });
    assert.equal(r2.controller.diagnosticsDetails()?.avplayError, "startup_timeout");
    assert.equal(r2.controller.incidentTrace()?.first?.stage, "avplay_seek");
    r2.controller.destroy();
});

test("visibility suspend/restore preserves the remaining avplay_seek startup deadline (#1089)", async () => {
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(14000);
    r.avplay.finishPrepare(); // avplay_seek deadline = 29000

    await r.h.clock.advance(4000); // t = 18000
    r.controller.suspend();
    await r.h.clock.advance(5000); // hidden at t = 23000
    r.controller.restore();
    await r.h.clock.advance(0);

    await r.h.clock.advance(5999); // t = 28999
    assert.equal(bodies(r.h, "/replan").length, 0);
    await r.h.clock.advance(1); // t = 29000
    assert.deepEqual(bodies(r.h, "/replan")[0]?.failure, { classification: "avplay_startup_timeout" });
    assert.equal(r.controller.incidentTrace()?.first?.code, "startup_timeout");
    r.controller.destroy();
});

test("prepareAsync completing while hidden sets avplay_seek deadline and respects it on restore (#1089)", async () => {
    // Subcase A: restore before the fresh 15s seek deadline (at t = 24000 > old 15000) fires only at t = 29000.
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(2000);
    r.controller.suspend();
    await r.h.clock.advance(12000); // t = 14000 while hidden

    r.avplay.finishPrepare(); // enters avplay_seek while hidden (deadline = 29000)
    await r.h.clock.advance(10000); // t = 24000 while still hidden (> old 15000)
    assert.equal(bodies(r.h, "/replan").length, 0, "startup_timeout does not fire while hidden");

    r.controller.restore();
    await r.h.clock.advance(4999); // t = 28999
    assert.equal(bodies(r.h, "/replan").length, 0, "fresh 15s seek deadline survives hidden prepareAsync");
    await r.h.clock.advance(1); // t = 29000
    assert.deepEqual(bodies(r.h, "/replan")[0]?.failure, { classification: "avplay_startup_timeout" });
    assert.equal(r.controller.incidentTrace()?.first?.code, "startup_timeout");
    r.controller.destroy();

    // Subcase B: restore after the seek deadline has elapsed fires immediately on restore.
    const r2 = await rig();
    r2.controller.play(MOVIE);
    await r2.h.clock.advance(2000);
    r2.controller.suspend();
    await r2.h.clock.advance(12000); // t = 14000 while hidden
    r2.avplay.finishPrepare(); // deadline = 29000
    await r2.h.clock.advance(20000); // t = 34000 while still hidden
    assert.equal(bodies(r2.h, "/replan").length, 0);
    r2.controller.restore();
    await r2.h.clock.advance(0);
    await r2.h.clock.advance(0);
    assert.deepEqual(bodies(r2.h, "/replan")[0]?.failure, { classification: "avplay_startup_timeout" });
    assert.equal(r2.controller.incidentTrace()?.first?.code, "startup_timeout");
    r2.controller.destroy();
});

function dropNextSeek(avplay: FakeAVPlay): { success?: () => void; error?: (err: { name: string }) => void } {
    const dropped: { success?: () => void; error?: (err: { name: string }) => void } = {};
    const realSeekTo = avplay.seekTo.bind(avplay);
    avplay.seekTo = (ms, success, error) => {
        avplay.seekTo = realSeekTo;
        avplay.calls.push(`seekTo ${ms}`);
        dropped.success = success;
        dropped.error = error;
    };
    return dropped;
}

test("hung start seek with dropped callback releases PendingTransport.seek on startup_timeout so fallback opens and ignores late callback (#1089)", async () => {
    // Case 1: callback dropped natively (AVPlay does not block close/open), recovery replan returns fallback route that opens & plays.
    const r = await rig();
    const dropped1 = dropNextSeek(r.avplay);

    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.ok(transportLock(r.avplay).seek !== undefined, "pending.seek is active during avplay_seek");
    assert.ok(dropped1.success !== undefined);

    await r.h.clock.advance(15000);
    assert.equal(transportLock(r.avplay).seek, undefined, "startup_timeout releases pending.seek");
    assert.equal(transportLock(r.avplay).closing, undefined, "closeTransport completes without hanging");
    assert.equal(bodies(r.h, "/replan").length, 1);
    assert.equal(r.avplay.urls.length, 2, "replacement stream opens instead of deadlocking on pending.seek");

    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(last(r.views).phase, "playing");

    // Late callback from superseded start seek must be ignored completely.
    const callsBefore = r.avplay.calls.length;
    dropped1.success();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(r.avplay.calls.length, callsBefore, "late callback touches nothing on the new transport");
    assert.equal(bodies(r.h, "/replan").length, 1);
    r.controller.destroy();

    // Case 2: dropped callback + adaptation_unavailable closes AVPlay cleanly and ends on error screen.
    const r2 = await rig();
    const dropped2 = dropNextSeek(r2.avplay);
    r2.controller.play(MOVIE);
    await r2.h.clock.advance(0);
    r2.avplay.finishPrepare();
    r2.server.next.push({ terminal: "adaptation_unavailable" });
    await r2.h.clock.advance(15000);
    assert.equal(transportLock(r2.avplay).seek, undefined);
    assert.equal(transportLock(r2.avplay).closing, undefined);
    assert.equal(r2.avplay.state, "NONE");
    assert.equal(last(r2.views).phase, "error");
    dropped2.error?.({ name: "UnknownError" });
    await r2.h.clock.advance(0);
    assert.equal(r2.avplay.state, "NONE");
    r2.controller.destroy();
});

test("hung start seek where AVPlay blocks close() sets deferredCloseGen on startup_timeout and closes on late callback (#1089)", async () => {
    // Case 3: adaptation_unavailable teardown while FakeAVPlay still holds native seek lock -> deferred close on late callback.
    const r = await rig();
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    r.server.next.push({ terminal: "adaptation_unavailable" });
    await r.h.clock.advance(15000);

    const lock = transportLock(r.avplay);
    assert.equal(lock.seek, undefined);
    assert.equal(lock.closing, undefined);
    assert.equal(lock.deferredCloseGen, lock.streamGen);
    assert.equal(last(r.views).phase, "error");
    assert.equal(r.avplay.state, "READY", "close() deferred while AVPlay still blocks during seekTo");

    const playsBefore = r.avplay.calls.filter(call => call === "play").length;
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "NONE", "late callback runs deferred closeAVPlay");
    assert.equal(lock.deferredCloseGen, undefined);
    assert.equal(r.avplay.calls.filter(call => call === "play").length, playsBefore, "late callback never calls play()");
    r.controller.destroy();

    // Case 4: recovery attempts exhaust cleanly without deadlocking while native seekTo holds AVPlay, then late callback frees AVPlay for Retry.
    const r2 = await rig();
    r2.controller.play(MOVIE);
    await r2.h.clock.advance(0);
    r2.avplay.finishPrepare();
    const openSpy = mock.method(r2.avplay, "open");
    try {
        await r2.h.clock.advance(15000);

        const replans2 = bodies(r2.h, "/replan");
        assert.equal(replans2.length, 3);
        assert.deepEqual(replans2[0]?.failure, { classification: "avplay_startup_timeout" });
        assert.deepEqual(replans2[1]?.failure, { classification: "avplay_open_failed" });
        assert.deepEqual(replans2[2]?.failure, { classification: "avplay_open_failed" });
        assert.equal(openSpy.mock.callCount(), 3, "automatic recovery attempts to open each returned fallback");
    } finally {
        openSpy.mock.restore();
    }

    const lock2 = transportLock(r2.avplay);
    assert.equal(lock2.seek, undefined);
    assert.equal(lock2.closing, undefined);
    assert.equal(lock2.deferredCloseGen, lock2.streamGen);
    assert.equal(last(r2.views).phase, "error");

    r2.avplay.finishSeek();
    await r2.h.clock.advance(0);
    assert.equal(r2.avplay.state, "NONE");
    assert.equal(lock2.deferredCloseGen, undefined);

    r2.controller.retryCompletion();
    await r2.h.clock.advance(0);
    r2.avplay.finishPrepare();
    await r2.h.clock.advance(0);
    r2.avplay.finishSeek();
    await r2.h.clock.advance(0);
    assert.equal(r2.avplay.state, "PLAYING");
    r2.controller.destroy();
});

test("teardown during a hung start seek bounds wait at startup deadline without breaking normal wait-for-seek (#1089)", async () => {
    // Subcase A: switching playback while start seek callback is dropped waits until remaining startup deadline, then opens replacement.
    const r = await rig();
    const dropped = dropNextSeek(r.avplay);
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(5000);

    r.controller.play({ ...MOVIE, fileId: "43", startSeconds: 0 });
    await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, 1, "replacement waits for active start seek while deadline has not expired");

    await r.h.clock.advance(9999);
    assert.equal(r.avplay.urls.length, 1, "still waiting at t = 14999 ms");
    await r.h.clock.advance(1);
    assert.equal(transportLock(r.avplay).seek, undefined);
    assert.equal(transportLock(r.avplay).closing, undefined);
    assert.equal(r.avplay.urls.length, 2, "bounded teardown releases pending.seek at startup deadline so replacement opens");

    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(last(r.views).phase, "playing");
    dropped.success?.();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
    assert.equal(r.h.clock.scheduled, 0);

    // Subcase B: back() while AVPlay holds native seek lock releases closing at remaining deadline, sets deferredCloseGen, and closes on late callback.
    const r2 = await rig();
    r2.controller.play(MOVIE);
    await r2.h.clock.advance(0);
    r2.avplay.finishPrepare();
    await r2.h.clock.advance(5000);

    r2.controller.back();
    await r2.h.clock.advance(9999);
    assert.ok(transportLock(r2.avplay).seek !== undefined);
    assert.equal(r2.avplay.state, "READY");

    await r2.h.clock.advance(1);
    const lock2 = transportLock(r2.avplay);
    assert.equal(lock2.seek, undefined);
    assert.equal(lock2.closing, undefined);
    assert.equal(lock2.deferredCloseGen, lock2.streamGen);
    assert.equal(r2.avplay.state, "READY");

    r2.avplay.finishSeek();
    await r2.h.clock.advance(0);
    assert.equal(r2.avplay.state, "NONE");
    assert.equal(lock2.deferredCloseGen, undefined);
    assert.equal(r2.h.clock.scheduled, 0);
    r2.controller.destroy();
});

// --- silo-apple e7a40904: startup settings freshness and deferred startup metadata ---

/** A rig whose controller shares the app's flusher and startup settings cache, as browse hands them to every Play. */
async function cachedRig(withHdr = false): Promise<Rig & { cache: StartupSettingsCache; flusher: PlayerSettingsFlusher }> {
    let cache: StartupSettingsCache | undefined;
    let flusher: PlayerSettingsFlusher | undefined;
    const r = await rig("p-owner", undefined, withHdr ? hdrPanel(true) : undefined, undefined, undefined, h => {
        flusher = new PlayerSettingsFlusher(sessionPlayerSettingsTransport(h.core.session), h.clock);
        cache = new StartupSettingsCache(h.clock, () => "scope", flusher);
        return { settingsFlusher: flusher, startupSettings: cache };
    });
    assert.ok(cache !== undefined && flusher !== undefined);
    if (!withHdr) new FakeSettings(r.h.fake);
    return { ...r, cache, flusher };
}
/** Settings reads each start sends before it asks for its plan (later reads belong to subtitles and Settings, not startup). */
const settingsReads = (r: Rig): number => {
    let reads = 0;
    let startup = false;
    for (const q of r.h.fake.requests) {
        if (q.path === "/playback/capabilities") startup = true;
        else if (q.path === "/playback/start") startup = false;
        else if (startup && q.path.startsWith("/settings")) reads++;
    }
    return reads;
};

test("a repeat Play within five minutes reuses the full startup settings read, and a stale one reads again (silo-apple e7a40904)", async () => {
    const r = await cachedRig();
    await playMovie(r);
    const first = settingsReads(r);
    assert.ok(first >= 3, "the first Play reads the settings capabilities, contract and values");
    const firstView = last(r.views);
    assert.ok(firstView.phase === "playing");
    await playMovie(r);
    assert.equal(settingsReads(r), first, "the repeat Play sends no settings read before its start");
    const repeat = last(r.views);
    assert.ok(repeat.phase === "playing");
    assert.deepEqual(repeat.seekIntervals, firstView.seekIntervals, "the cached read applies the same seek intervals");
    assert.equal(only(bodies(r.h, "/playback/start").slice(1)).quality_preference, bodies(r.h, "/playback/start")[0]?.quality_preference, "and the same playback defaults");
    await r.h.clock.advance(300_000);
    await playMovie(r);
    assert.equal(settingsReads(r), first * 2, "five minutes on, the Play reads every setting again");
    r.controller.destroy();
});

for (const batched of [true, false]) test(`one slow settings answer does not hold up the other startup reads (${batched ? "batched" : "single"} reads)`, async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.remainingRows = settings.recapRows = true;
    settings.hdrRows = true;
    settings.bufferingRows = true;
    settings.supportsBatchedEffective = batched;
    settings.profile().set("playback.preferred_quality", "1080p");
    settings.profile().set(BITRATE_KEY, 4000);
    const slow = r.h.fake.hold(operations.effectiveSettings([NEXT_UP_KEY]).path);
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    const asked = new Set(r.h.fake.requests.filter(q => q.path.startsWith("/settings/values/effective?")).flatMap(q => new URL(q.path, "https://fake.invalid").searchParams.getAll("keys")));
    for (const key of [NEXT_UP_KEY, "playback.intro_skip_mode", recapKey, "playback.auto_skip_credits", "playback.buffering_quality_mode", "playback.auto_play_next", HDR_KEY, ...SEEK_KEYS, "playback.preferred_quality", BITRATE_KEY]) {
        assert.ok(asked.has(key), `${key} is asked for while another answer is out`);
    }
    assert.equal(bodies(r.h, "/playback/start").length, 0, "the start still waits for every answer");
    slow.release();
    await r.h.clock.advance(0);
    const start = only(bodies(r.h, "/playback/start"));
    assert.deepEqual([start.quality_preference, start.bandwidth_cap_kbps], ["1080p", 4000]);
    r.controller.destroy();
});

test("a startup read with an unanswered request is not reused, and a player setting written meanwhile retires the cache", async () => {
    const r = await cachedRig(true);
    const settings = new FakeSettings(r.h.fake);
    settings.hdrRows = true;
    r.h.fake.script(operations.effectiveSettings([HDR_KEY]).path, problem(403, "forbidden", "Setting unavailable"));
    await playMovie(r);
    const first = settingsReads(r);
    await playMovie(r);
    assert.equal(settingsReads(r), first * 2, "the HDR read failed, so the next Play cannot skip its own");
    assert.equal(r.cache.fresh() !== undefined, true, "the complete second read is cached");
    r.flusher.enqueue(SEEK_BACK_KEY, 15);
    assert.equal(r.cache.fresh(), undefined, "a queued player setting retires it");
    r.controller.destroy();
});

test("the Info pane's catalog detail and chapters wait for the plan's first frame (silo-apple e7a40904)", async () => {
    const r = await rig();
    const detail = (): number => r.h.fake.requests.filter(q => q.path === operations.getCatalogItem(MOVIE.contentId).path).length;
    // The file's track read shares the chapters' path and still goes out with the plan.
    const fileReads = (): number => r.h.fake.requests.filter(q => q.path === `/watch/${encodeURIComponent(MOVIE.contentId)}?file_id=${MOVIE.fileId}`).length;
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    assert.ok(r.h.fake.requests.some(q => q.path === "/playback/start"), "the plan is adopted");
    assert.equal(detail(), 0, "nothing competes with the stream's first segments before its first frame");
    const beforeFrame = fileReads();
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(detail(), 1, "the first frame reads the detail once");
    assert.equal(fileReads(), beforeFrame + 1, "and the chapters once");
    r.controller.destroy();
});

test("endCreditsStart counts credits only in the file's tail, as PlayerMarkerTimeline does", () => {
    const credits = (startSeconds: number): { kind: "credits"; startSeconds: number; endSeconds: number } => ({ kind: "credits", startSeconds, endSeconds: startSeconds + 60 });
    // An episode's tail is the last 450 s or 40%; anything else's is the last 900 s or 25%.
    assert.equal(endCreditsStart([credits(2_200)], 2_600, true), 2_200);
    assert.equal(endCreditsStart([credits(2_100)], 2_600, true), undefined, "credits before the episode's tail never finish it");
    assert.equal(endCreditsStart([credits(6_300)], 7_200, false), 6_300);
    assert.equal(endCreditsStart([credits(6_200)], 7_200, false), undefined, "credits before the film's tail never finish it");
    assert.equal(endCreditsStart([credits(700), credits(950)], 1_000, true), 950, "the latest credits in the tail");
    assert.equal(endCreditsStart([credits(2_200)], undefined, true), undefined);
    assert.equal(endCreditsStart([{ kind: "intro", startSeconds: 2_300, endSeconds: 2_400 }], 2_600, true), undefined);
});

// --- silo-apple 199deab1: say what finished instead of offering On Deck as Up Next ---

test("a movie that stops short of its end does not claim the viewer finished it", async () => {
    const r = await autoplayRig(true);
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    await playMovie(r, { ...MOVIE, contentId: "movie:m0001" });
    r.avplay.tick(1_200_000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(15000);
    const done = completion(r);
    assert.equal(done.state, "ready");
    assert.equal(done.status, "upNext.headingFinished");
    assert.equal(done.finishedTitle, undefined, "Keep Watching resumes the unfinished movie instead");
    assert.equal(done.offersKeepWatching, true);
    r.controller.destroy();
});

test("the prompt before the end names what finished only once the item reaches its end credits", async () => {
    const r = await autoplayRig(false, 60);
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    await playMovie(r, { ...MOVIE, contentId: "movie:m0001" });
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    r.avplay.tick((view.durationSeconds - 50) * 1000);
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    const prompt = last(r.views);
    assert.ok(prompt.phase === "playing" && prompt.upNext !== undefined);
    assert.equal(prompt.upNext.next, undefined, "On Deck is never the Up Next pick");
    assert.equal(prompt.upNext.finishedTitle, undefined, "a film with no credits marker is still playing, not finished");
    assert.equal(prompt.upNext.status, "More To Watch");
    r.controller.destroy();
});

// --- silo-apple 8b41df2e: the player's Sleep Timer ---

const sleepRemaining = (r: Rig): number | undefined => {
    const view = last(r.views);
    return view.phase === "playing" || view.phase === "paused" ? view.hud?.sleepTimer : undefined;
};

test("a Sleep Timer duration starts it over, the HUD counts it down, and Off cancels it", async () => {
    const r = await rig();
    await playMovie(r);
    assert.equal(sleepRemaining(r), undefined, "Off until picked");
    r.controller.setSleepTimer(15);
    assert.equal(sleepRemaining(r), 900);
    await r.h.clock.advance(1000);
    assert.equal(sleepRemaining(r), 899, "the row reads the time left");
    r.controller.setSleepTimer(5);
    assert.equal(sleepRemaining(r), 300, "another duration starts it over");
    r.controller.setSleepTimer(0);
    assert.equal(sleepRemaining(r), undefined, "Off cancels it");
    await r.h.clock.advance(400_000);
    assert.equal(r.avplay.state, "PLAYING", "a cancelled timer pauses nothing");
    r.controller.destroy();
});

test("the Sleep Timer running out pauses playback as a Pause press does", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.setSleepTimer(5);
    await r.h.clock.advance(300_000);
    assert.equal(r.avplay.state, "PAUSED");
    assert.equal(last(r.views).phase, "paused");
    assert.equal(sleepRemaining(r), undefined, "the timer is Off again");
    r.controller.destroy();
});

test("the Sleep Timer running out during the Up Next countdown stops it, and Play Now still works", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    r.controller.setSleepTimer(5);
    // The episode ends a few seconds before the timer runs out.
    await r.h.clock.advance(295_000);
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(completion(r).next?.contentId, "episode:s1e13");
    assert.notEqual(completion(r).countdown, undefined, "the next episode counts down");
    await r.h.clock.advance(6_000);
    assert.equal(completion(r).countdown, undefined, "the timer stopped the countdown");
    await r.h.clock.advance(30_000);
    assert.equal(bodies(r.h, "/start").length, 1, "nothing starts while the viewer sleeps");
    r.controller.playNext();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "Play Now still starts the next episode");
    r.controller.destroy();
});

test("the Sleep Timer running out while the next item loads keeps it paused when it starts", async () => {
    const r = await autoplayRig(true);
    await playMovie(r, EPISODE);
    r.controller.setSleepTimer(5);
    const view = last(r.views);
    assert.ok(view.phase === "playing" && view.durationSeconds !== undefined);
    await r.h.clock.advance(298_000);
    r.avplay.tick(view.durationSeconds * 1000);
    r.avplay.listener?.onstreamcompleted();
    for (let step = 0; step < 6; step++) await r.h.clock.advance(0);
    r.controller.playNext();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2, "the next episode is loading");
    // The timer runs out while the next episode prepares.
    await r.h.clock.advance(3_000);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PAUSED", "the load starts paused instead of playing");
    r.controller.destroy();
});

function rowView(r: Rig) {
    const view = last(r.views);
    assert.ok(view.phase === "playing" || view.phase === "paused");
    return view;
}

test("a row selection saves the previous position before starting and Return plays its exact file at that second", async () => {
    const r = await episodeRig();
    const first = await playMovie(r, { ...EPISODE, seriesId: "series:s1", seasonNumber: 1, episodeNumber: 2 });
    r.avplay.tick(400000);
    await r.h.clock.advance(0);
    const pick = rowView(r).shelf?.items[0];
    assert.equal(pick?.contentId, "episode:s1e13");
    for (const stale of [{ ...pick, fileId: "another-file" }, { ...pick, contentId: "episode:gone" }]) r.controller.playNext(stale);
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1, "only an item still in the row can start");
    assert.equal(r.h.fake.requests.some(req => req.method === "DELETE"), false);
    const stop = r.h.fake.hold("/playback/" + first);
    r.controller.playNext(pick);
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1);
    stop.release();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    const back = rowView(r).returnTitle;
    assert.equal(back?.contentId, EPISODE.contentId);
    assert.equal(back?.fileId, "42");
    assert.equal(back?.startSeconds, 400);
    assert.equal(r.h.fake.requests.find(req => req.method === "DELETE" && req.path === "/playback/" + first)?.body?.position, 400);
    r.controller.playNext(back);
    await r.h.clock.advance(0);
    assert.deepEqual(bodies(r.h, "/start").map(body => body.start_position), [0, 0, 400]);
    r.controller.destroy();
});

test("Return to the prior title expires at 30 seconds from first picture, even while paused", async () => {
    const r = await episodeRig();
    await playMovie(r, EPISODE);
    r.controller.playNext(rowView(r).shelf?.items[0]);
    await r.h.clock.advance(2000);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    r.controller.setPaused(true);
    const back = rowView(r).returnTitle;
    assert.equal(back?.contentId, EPISODE.contentId);
    await r.h.clock.advance(29999);
    assert.equal(rowView(r).returnTitle, back);
    await r.h.clock.advance(1);
    assert.equal(rowView(r).returnTitle, undefined);
    r.controller.playNext(back);
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    r.controller.destroy();
});

test("Return to the prior title stays alive past 30 seconds while controls are open and clears when they hide", async () => {
    const r = await episodeRig();
    await playMovie(r, EPISODE);
    r.controller.playNext(rowView(r).shelf?.items[0]);
    await r.h.clock.advance(2000);
    r.controller.setControlsVisible(true);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    const back = rowView(r).returnTitle;
    assert.equal(back?.contentId, EPISODE.contentId);
    await r.h.clock.advance(45000);
    assert.equal(rowView(r).returnTitle, back, "controls keep Return to alive past 30s");
    r.controller.setControlsVisible(false);
    await r.h.clock.advance(0);
    assert.equal(rowView(r).returnTitle, undefined, "clears as soon as controls hide after 30s elapsed");
    r.controller.destroy();
});

test("SkipPrompt runs a 10s timer, returns untimed when controls open, and only dismisses timed pills", async () => {
    assert.equal(SKIP_PROMPT_MS, 10000);
    const clock = new ManualClock();
    let expired = 0;
    const prompt = new SkipPrompt(clock, () => { expired++; });
    prompt.update("ep|20", "playing", "skip", false);
    assert.equal(prompt.visible, true);
    assert.equal(prompt.timed, true);
    await clock.advance(9999);
    assert.equal(prompt.visible, true);
    assert.equal(prompt.timed, true);
    await clock.advance(1);
    assert.equal(expired, 1);
    assert.equal(prompt.visible, false);
    // Opening controls brings back the timed-out ask offer untimed.
    prompt.update("ep|20", "playing", "skip", true);
    assert.equal(prompt.visible, true);
    assert.equal(prompt.timed, false);
    assert.equal(prompt.dismiss(), false, "Back does not dismiss an untimed pill");
    assert.equal(prompt.visible, true);
    // Closing controls hides the untimed pill again.
    prompt.update("ep|20", "playing", "skip", false);
    assert.equal(prompt.visible, false);
    // Leaving the range clears expiredKey so re-entering gets a full 10s timer.
    prompt.update(undefined, "playing", "skip", false);
    prompt.update("ep|20", "playing", "skip", true);
    assert.equal(prompt.visible, true);
    assert.equal(prompt.timed, true);
    // Expiring while controls are open transitions straight to untimed.
    await clock.advance(10000);
    assert.equal(prompt.visible, true);
    assert.equal(prompt.timed, false);
    assert.equal(prompt.resolve(), true, "Select resolves an untimed pill for good");
    assert.equal(prompt.visible, false);
    prompt.update("ep|20", "playing", "skip", true);
    assert.equal(prompt.visible, false);
    // Undo never returns untimed after expiry.
    prompt.update("ep|undo|20", "playing", "undo", true);
    assert.equal(prompt.visible, true);
    assert.equal(prompt.timed, true);
    await clock.advance(10000);
    assert.equal(prompt.visible, false);
    prompt.update("ep|undo|20", "playing", "undo", true);
    assert.equal(prompt.visible, false);
});

test("overlapping intro and recap markers prioritize intro in skipMarkers", async () => {
    const r = await rig();
    r.h.fake.scripted.set("/markers/files/42", [{ status: 200, body: { file_id: "42", marker_segments: [
        { kind: "recap", start_seconds: 10, end_seconds: 40 },
        { kind: "intro", start_seconds: 20, end_seconds: 60 },
    ] } }]);
    await playMovie(r);
    r.avplay.tick(25000);
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.equal(view.phase, "playing");
    assert.equal(view.skipMarker?.kind, "intro");
    assert.deepEqual(view.skipMarkers?.map(m => m.kind), ["intro", "recap"]);
    r.controller.destroy();
});

test("opening the row resumes discovery once across seasons and respects both Profile spoiler settings", async () => {
    const r = await episodeRig(() => ({ hidesImages: true, hidesOverviews: true }));
    r.catalog.episodeStills = true;
    r.catalog.progress.set("episode:s1e22", 45);
    await playMovie(r, EPISODE);
    const reads = (id: string) => r.h.fake.requests.filter(req => req.path === "/watch/" + encodeURIComponent(id)).length;
    assert.equal(reads("episode:s1e13"), 1);
    assert.equal(reads("episode:s1e21"), 0);
    r.controller.loadEpisodeRow();
    r.controller.loadEpisodeRow();
    await r.h.clock.advance(0);
    const items = rowView(r).shelf?.items;
    assert.deepEqual(items?.map(item => item.contentId), ["episode:s1e13", "episode:s1e21", "episode:s1e22", "episode:s1e23"]);
    assert.equal(items?.[0]?.hideBackdrop, true);
    assert.equal(items?.[0]?.overview, undefined);
    assert.equal(items?.[2]?.hideBackdrop, undefined);
    assert.equal(items?.[2]?.startSeconds, 45);
    assert.equal(reads("episode:s1e13"), 1);
    assert.equal(reads("episode:s1e21"), 1);
    r.controller.showUpNext();
    await r.h.clock.advance(0);
    assert.equal(rowView(r).upNext?.next?.contentId, "episode:s1e13");
    assert.equal(rowView(r).shelf, undefined);
    r.controller.destroy();
});

test("a Watch Party offers no episode row and Down starts no discovery", async () => {
    const r = await episodeRig();
    await playMovie(r, { ...EPISODE, watchParty: true });
    const before = r.h.fake.requests.length;
    r.controller.loadEpisodeRow();
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.length, before);
    assert.equal(rowView(r).shelf, undefined);
    r.controller.destroy();
});

for (const change of ["title", "Profile", "close"]) test("late episodes cannot update playback after " + change, async () => {
    const r = await episodeRig();
    await playMovie(r, EPISODE);
    const path = "/watch/" + encodeURIComponent("episode:s1e21");
    const held = r.h.fake.hold(path, true);
    r.controller.loadEpisodeRow();
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.requests.filter(req => req.path === path).length, 1);
    if (change === "title") await playMovie(r);
    else if (change === "Profile") r.h.core.profiles.clear();
    else r.controller.back();
    const before = r.views.length;
    held.release();
    await r.h.clock.advance(0);
    assert.equal(r.views.length, before);
    assert.equal(r.h.fake.requests.filter(req => req.path === "/watch/" + encodeURIComponent("episode:s1e22")).length, 0);
    r.controller.destroy();
});

test("opening Up Next in Shuffle reads one pick and Select advances it only after STOP", async () => {
    const r = await autoplayRig(false);
    for (let read = 0; read < 3; read++) {
        scriptParts(r, [{ file_id: "42", duration_seconds: 7200 }]);
        r.h.fake.script("/watch/movie-2", pickAnswer("movie-2", "Second", "43"));
    }
    r.h.fake.script("/shuffles/sh1", shuffleAnswer(MOVIE.contentId, "movie-2"));
    r.h.fake.script("/shuffles/sh1/advance", shuffleAnswer("movie-2", "movie-4"));
    r.server.items.set("movie-2", ["43"]);
    const id = await playMovie(r, { ...MOVIE, shuffleId: "sh1", startSeconds: 0 });
    assert.equal(shuffleReads(r), 0);
    r.controller.loadEpisodeRow();
    await r.h.clock.advance(0);
    assert.equal(shuffleReads(r), 1);
    const row = rowView(r).shelf;
    assert.equal(row?.kind, "upNext");
    assert.deepEqual(row.items.map(item => item.contentId), ["movie-2"]);
    const stop = r.h.fake.hold("/playback/" + id);
    r.controller.playNext(row.items[0]);
    await r.h.clock.advance(0);
    const advances = () => r.h.fake.requests.filter(request => request.path === "/shuffles/sh1/advance").map(request => request.body);
    assert.equal(advances().length, 0);
    stop.release();
    await r.h.clock.advance(0);
    assert.deepEqual(advances(), [{ from_content_id: MOVIE.contentId }]);
    assert.equal(bodies(r.h, "/start")[1]?.file_id, "43");
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.equal(rowView(r).returnTitle?.contentId, MOVIE.contentId);
    assert.equal(rowView(r).returnTitle?.shuffleId, undefined);
    r.controller.destroy();
});

test("closing the player drops Return to and discards an old title selection", async () => {
    const r = await episodeRig();
    await playMovie(r, EPISODE);
    r.controller.playNext(rowView(r).shelf?.items[0]);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    const back = rowView(r).returnTitle;
    assert.ok(back);
    r.controller.back();
    await r.h.clock.advance(0);
    r.controller.playNext(back);
    await r.h.clock.advance(30000);
    assert.equal(bodies(r.h, "/start").length, 2);
    assert.equal(last(r.views).phase, "closed");
    r.controller.destroy();
});

for (const kind of ["deck", "episodes"] as const) test("a paused selection from " + kind + " leaves the old controls before STOP returns", async () => {
    const r = await episodeRig();
    r.catalog.fileIds.set("movie:m0001", "42");
    r.server.items.set("movie:m0001", ["42"]);
    const id = await playMovie(r, kind === "deck" ? { ...MOVIE, contentId: "movie:m0001" } : EPISODE);
    await r.h.clock.advance(0);
    r.controller.setPaused(true);
    const view = rowView(r);
    assert.equal(view.phase, "paused");
    assert.equal(view.shelf?.kind, kind);
    const pick = view.shelf.items[0]!;
    const stop = r.h.fake.hold("/playback/" + id);
    r.controller.playNext(pick);
    assert.deepEqual(last(r.views), { phase: "loading", title: pick.title });
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 1);
    stop.release();
    await r.h.clock.advance(0);
    assert.equal(bodies(r.h, "/start").length, 2);
    r.controller.destroy();
});
