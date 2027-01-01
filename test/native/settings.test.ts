import assert from "node:assert/strict";
import { test } from "node:test";
import { operations } from "../../src/api/operations.ts";
import { ADVISORY_KEY } from "../../src/contracts/v2/settingsRows.ts";
import { AUDIO_KEY, HDR_KEY, HIDDEN_KEY, HIDE_WATCHED_KEY, HOME_PREFERENCE_KEYS, NEW_RELEASES_FIRST_KEY, NEXT_UP_MODE_KEY, SETTINGS_KEYS, SUBTITLE_SYNC_KEY, TV_TIMEZONE_KEY, decodeEffectiveSettings, decodeExplicitSettings, decodeOverlayConfig, decodeSettingsCapabilities, decodeSettingsContract, decodeSettingValue, numericLibraryId, profileSettings, type SettingsKey } from "../../src/contracts/v2/settings.ts";
import { DEFAULT_APPEARANCE } from "../../src/contracts/v2/subtitles.ts";
import { setAppLanguage } from "../../src/i18n/language.ts";
import { registerSourceCatalogs } from "./support/catalogs.ts";
import { PlaybackController } from "../../src/player/controller.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { SettingsState } from "../../src/ui/settingsState.ts";
import { rowValue, settingsRows } from "../../src/ui/settingsRows.ts";
import { connected, signIn } from "./support/harness.ts";
import { settle } from "./support/clock.ts";
import { FakeCatalog } from "./support/fakeCatalog.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { fixture, problem } from "./support/fakeSilo.ts";
import { WireError } from "../../src/contracts/v2/wire.ts";

const DOLBY_VISION_KEY = "player.dolby_vision_enabled";
const SEEK_CACHE_KEY = "player.seek_cache_enabled";
const QUALITY = "playback.preferred_quality" as SettingsKey;
const BITRATE = "playback.max_bitrate_kbps" as SettingsKey;
const SEEK_BACK = "player.video_skip_back_seconds" as SettingsKey;
const SEEK_FORWARD = "player.video_skip_forward_seconds" as SettingsKey;
const AUDIOBOOK_BACK = "player.audiobook_skip_back_seconds" as SettingsKey;
const AUDIOBOOK_FORWARD = "player.audiobook_skip_forward_seconds" as SettingsKey;
const TITLE_ART_KEY = "ui.title_art" as SettingsKey;

const AUTO = "playback.auto_play_next";
const ENABLED = "playback.next_up_enabled";
const SECONDS = "playback.next_up_prompt_seconds";

async function episodeSettings(revision = 33) {
    const h = await setup(true);
    h.fakeSettings.revision = revision;
    h.fakeSettings.remainingRows = true;
    const device = h.fakeSettings.device("p-owner", h.core.session.http.deviceId);
    const writes = () => h.fake.requests.filter(r => r.method === "PUT" || r.method === "DELETE").map(r => [r.method, r.path, r.body]);
    return { ...h, device, profile: h.fakeSettings.profile(), writes };
}

test("Auto-skip recaps follows the Profile until overridden on this TV and reset", async () => {
    const { state, profile, device, fakeSettings, fake, writes } = await episodeSettings(39);
    const key = "playback.auto_skip_recap";
    profile.set(key, true);
    await state.load();
    assert.equal(state.definitions.some(def => def.key === key), false);
    assert.equal(fake.requests.some(r => r.path.includes(key)), false, "no read without a definition");

    fakeSettings.recapRows = true;
    await state.load();
    assert.equal(state.effective.get(key)?.value, true);
    assert.deepEqual(state.playbackOverrides, []);
    await state.save(key, false);
    assert.equal(device.get(key), false);
    assert.equal(state.effective.get(key)?.value, false);
    assert.deepEqual(state.playbackOverrides, [key]);
    await state.reset(key);
    assert.deepEqual(writes(), [
        ["PUT", "/settings/values/playback.auto_skip_recap?scope=profile_device", { value: false }],
        ["DELETE", "/settings/values/playback.auto_skip_recap?scope=profile_device", undefined],
    ]);
    assert.equal(device.has(key), false);
    assert.equal(profile.get(key), true);
    assert.equal(state.effective.get(key)?.value, true);
    assert.deepEqual(state.playbackOverrides, []);
    state.stop();
});

test("Live TV buffer uses the revision 39 device override and preserves an inherited value outside the picker", async () => {
    const { state, profile, device, fakeSettings, fake, writes } = await episodeSettings(38);
    const key = "tv.live_buffer_seconds";
    fakeSettings.liveBufferDefault = 5;
    profile.set(key, 7);
    await state.load();
    assert.equal(fake.requests.some(r => r.path.includes(key)), false);
    fakeSettings.revision = 39;
    await state.load();
    assert.equal(state.scope(key), "profile_device");
    assert.equal(state.effective.get(key)?.value, 7);
    await state.save(key, 0);
    assert.equal(device.get(key), 0);
    assert.deepEqual(state.playbackOverrides, [key]);
    await state.reset(key);
    assert.deepEqual(writes(), [
        ["PUT", "/settings/values/tv.live_buffer_seconds?scope=profile_device", { value: 0 }],
        ["DELETE", "/settings/values/tv.live_buffer_seconds?scope=profile_device", undefined],
    ]);
    assert.equal(profile.get(key), 7);
    assert.equal(state.effective.get(key)?.value, 7);
    assert.deepEqual(state.playbackOverrides, []);
    state.stop();
});

test("Live TV buffer accepts nonnegative whole seconds and requires the device-first enum", () => {
    const key = "tv.live_buffer_seconds";
    for (const seconds of [0, 5, 7, 10]) assert.equal(decodeSettingValue(key, seconds), seconds);
    for (const bad of [-1, 1.5, null, "5", true, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => decodeSettingValue(key, bad), WireError);
    const schema = { type: "enum", values: [0, 5, 10, 15].map(value => ({ value })) };
    const decode = (change = {}) => decodeSettingsContract({ api_version: 1, revision: 40, option_sets: {}, definitions: [{
        key, introduced_in: 39, persistence: "remote", allowed_scopes: ["profile", "profile_device"],
        resolution_order: ["profile_device", "profile", "default"], value_schema: schema,
        default_value: 0, admin_default: true, recommended_control: "select", ...change,
    }] }).definitions.map(def => def.key);
    assert.deepEqual(decode(), [key]);
    for (const change of [
        { introduced_in: 38 }, { allowed_scopes: ["profile"] }, { resolution_order: ["profile", "profile_device", "default"] },
        { persistence: "local" }, { default_value: 5 }, { value_schema: { ...schema, nullable: true } },
        { value_schema: { ...schema, values: [{ value: 0 }, { value: "5" }, { value: 10 }] } },
    ]) assert.deepEqual(decode(change), []);
});

test("Channel logos save for the Profile and clear this TV's own value, which would hide it", async () => {
    const { state, profile, device, fakeSettings, fake, writes } = await episodeSettings(39);
    const key = "tv.on_screen_logos";
    const row = () => settingsRows("playback", state).find(item => item.key === key);
    await state.load();
    assert.equal(row(), undefined);
    assert.equal(fake.requests.some(r => r.path.includes(key)), false, "no read without a definition");

    fakeSettings.channelLogos = true;
    await state.load();
    assert.equal(row()?.title, "Channel logos on screen");
    assert.equal(rowValue(row()!, state), true);
    await state.save(key, false);
    assert.equal(profile.get(key), false);
    assert.equal(rowValue(row()!, state), false);
    assert.deepEqual(state.playbackOverrides, []);

    device.set(key, false);
    await state.load();
    assert.deepEqual(state.playbackOverrides, [key]);
    await state.save(key, true);
    assert.equal(state.error, undefined);
    assert.equal(profile.get(key), true);
    assert.equal(device.has(key), false);
    assert.equal(rowValue(row()!, state), true);
    assert.deepEqual(state.playbackOverrides, []);

    device.set(key, false);
    await state.load();
    await state.reset(key);
    assert.equal(rowValue(row()!, state), true);
    const path = "/settings/values/tv.on_screen_logos?scope=";
    assert.deepEqual(writes(), [
        ["PUT", path + "profile", { value: false }],
        ["PUT", path + "profile", { value: true }],
        ["DELETE", path + "profile_device", undefined],
        ["DELETE", path + "profile_device", undefined],
    ]);
    state.stop();
});

for (const failing of ["profile", "profile_device"] as const) test(`a channel logo save whose ${failing} request fails says so, keeps this TV's value and finishes on retry`, async () => {
    const { state, profile, device, fakeSettings, fake, writes } = await episodeSettings(39);
    const key = "tv.on_screen_logos";
    const path = `/settings/values/${key}?scope=`;
    fakeSettings.channelLogos = true;
    device.set(key, false);
    await state.load();
    fake.script(path + failing, problem(503, "unavailable", "private"));
    await state.save(key, true);
    assert.ok(state.error);
    assert.equal(state.canRetry, true);
    assert.equal(device.get(key), false);
    assert.equal(profile.get(key), failing === "profile" ? undefined : true);
    await state.retry();
    assert.equal(state.error, undefined);
    assert.equal(profile.get(key), true);
    assert.equal(device.has(key), false);
    const save = ["PUT", path + "profile", { value: true }], clear = ["DELETE", path + "profile_device", undefined];
    assert.deepEqual(writes(), failing === "profile" ? [save, save, clear] : [save, clear, clear]);
    state.stop();
});

test("Auto-skip recaps appears between the other skips and respects Profile-only servers", async () => {
    const { state, fakeSettings, writes } = await episodeSettings(24);
    const rows = () => settingsRows("playback", state);
    await state.load();
    assert.deepEqual(rows().map(row => row.title), ["Skip Intros", "Skip Credits"]);
    fakeSettings.recapRows = true;
    fakeSettings.devicePlayback = false;
    await state.load();
    assert.deepEqual(rows().map(row => row.title), ["Skip Intros", "Auto-skip recaps", "Skip Credits"]);
    const recap = rows()[1]!;
    assert.equal(rowValue(recap, state), false);
    await state.save(recap.key, true);
    assert.equal(rowValue(recap, state), true);
    assert.deepEqual(writes(), [["PUT", "/settings/values/playback.auto_skip_recap?scope=profile", { value: true }]]);
    assert.deepEqual(state.playbackOverrides, []);
    state.stop();
});

test("Next episode follows the Profile until any one of this TV's three overrides is set", async () => {
    const { state, profile, device, writes } = await episodeSettings();
    for (const [enabled, auto, mode] of [[true, true, "autoPlay"], [true, false, "ask"], [false, true, "off"], [false, false, "off"]] as const) {
        profile.set(ENABLED, enabled);
        profile.set(AUTO, auto);
        await state.load();
        assert.deepEqual(state.availableNextEpisodeModes, ["autoPlay", "ask", "off"]);
        assert.equal(state.nextEpisodeMode(), mode);
        assert.equal(state.hasNextEpisodeDeviceOverride, false);
    }
    for (const [key, value] of [[SECONDS, 60], [ENABLED, true], [AUTO, true]] as const) {
        device.clear();
        device.set(key, value);
        await state.load();
        assert.equal(state.hasNextEpisodeDeviceOverride, true);
        assert.equal(state.nextEpisodeMode(), key === ENABLED ? "ask" : "off");
    }
    assert.deepEqual(writes(), []);
    state.stop();
});

test("each Next episode mode pins both flags on this TV, preserving every saved prompt time", async () => {
    for (const [mode, enabled, auto] of [["autoPlay", true, true], ["ask", true, false], ["off", false, false]] as const) {
        const { state, profile, device, writes } = await episodeSettings();
        for (const time of [0, 10, 30, 60, 120]) {
            device.clear();
            device.set(SECONDS, time);
            profile.set(SECONDS, 30);
            profile.set(ENABLED, true);
            profile.set(AUTO, true);
            await state.load();
            const before = writes().length;
            await state.setNextEpisodeMode(mode);
            assert.equal(state.error, undefined);
            assert.deepEqual(writes().slice(before), [
                ["PUT", "/settings/values/playback.next_up_enabled?scope=profile_device", { value: enabled }],
                ["PUT", "/settings/values/playback.auto_play_next?scope=profile_device", { value: auto }],
            ]);
            assert.deepEqual([...profile], [[SECONDS, 30], [ENABLED, true], [AUTO, true]]);
            profile.set(ENABLED, !enabled);
            profile.set(AUTO, !auto);
            await state.load();
            assert.equal(state.nextEpisodeMode(), mode);
            assert.equal(state.effective.get(SECONDS)?.value, time);
            assert.equal(device.get(SECONDS), time);
        }
        state.stop();
    }
});

test("Next episode below revision 33 only reads and writes Auto-play and cannot select Off", async () => {
    const { state, fake, writes } = await episodeSettings(32);
    await state.load();
    assert.deepEqual(state.availableNextEpisodeModes, ["autoPlay", "ask"]);
    assert.equal(state.nextEpisodeMode(), "autoPlay");
    await state.setNextEpisodeMode("ask");
    assert.equal(state.nextEpisodeMode(), "ask");
    await state.setNextEpisodeMode("autoPlay");
    await state.setNextEpisodeMode("off");
    assert.equal(state.nextEpisodeMode(), "autoPlay");
    assert.deepEqual(writes(), [
        ["PUT", "/settings/values/playback.auto_play_next?scope=profile_device", { value: false }],
        ["PUT", "/settings/values/playback.auto_play_next?scope=profile_device", { value: true }],
    ]);
    assert.equal(fake.requests.some(r => r.path.includes(ENABLED)), false);
    state.stop();
});

test("Next episode never writes a Profile when the Server cannot save device overrides", async () => {
    const { state, fakeSettings, writes } = await episodeSettings();
    fakeSettings.scopes = ["profile"];
    await state.load();
    assert.deepEqual(state.availableNextEpisodeModes, []);
    await state.setNextEpisodeMode("ask");
    assert.deepEqual(writes(), []);
    state.stop();
});

test("Retry rechecks both Next episode overrides after a partial save and writes only the missing flag", async () => {
    const { state, device, fake, clock, writes } = await episodeSettings();
    await state.load();
    const autoPath = "/settings/values/playback.auto_play_next?scope=profile_device";
    const enabledPath = "/settings/values/playback.next_up_enabled?scope=profile_device";
    fake.script(autoPath, problem(503, "unavailable", "Unavailable"));
    await state.setNextEpisodeMode("ask");
    assert.match(state.error ?? "", /confirm/);
    assert.equal(state.canRetry, true);
    assert.equal(device.get(ENABLED), true);
    assert.equal(device.has(AUTO), false);
    await clock.advance(60_000);
    assert.deepEqual(writes(), [["PUT", enabledPath, { value: true }], ["PUT", autoPath, { value: false }]]);
    const before = fake.requests.length;
    await state.retry();
    assert.equal(state.error, undefined);
    assert.equal(state.nextEpisodeMode(), "ask");
    for (const key of [ENABLED, AUTO]) {
        assert.ok(fake.requests.slice(before).some(r => r.method === "GET" && r.path.includes("scope=profile_device") && r.path.includes(key)));
    }
    assert.deepEqual(writes(), [["PUT", enabledPath, { value: true }], ["PUT", autoPath, { value: false }], ["PUT", autoPath, { value: false }]]);
    state.stop();
});

test("losing Profile authority during a Next episode save prevents the second write", async () => {
    const { state, fake, core, clock, writes } = await episodeSettings();
    await state.load();
    const path = "/settings/values/playback.next_up_enabled?scope=profile_device";
    const hold = fake.hold(path, true);
    const saving = state.setNextEpisodeMode("off");
    await clock.advance(0);
    core.profiles.clear();
    hold.release();
    await saving;
    assert.deepEqual(writes(), [["PUT", path, { value: false }]]);
    assert.equal(state.loaded, false);
    assert.equal(state.effective.size, 0);
    assert.equal(state.canRetry, false);
});

test("device save leaves disagreeing profile intact and clear reveals profile", async () => {
    const { state, core, fakeSettings, fake } = await setup(true);
    const device = fakeSettings.device("p-owner", core.session.http.deviceId);
    fakeSettings.profile().set(QUALITY, "1080p");
    device.set(QUALITY, "480p");
    await state.load();
    assert.equal(state.effective.get(QUALITY)?.value, "480p");
    await state.save(QUALITY, "720p");
    assert.equal(device.get(QUALITY), "720p");
    assert.equal(fakeSettings.profile().get(QUALITY), "1080p");
    await state.reset(QUALITY);
    assert.equal(device.has(QUALITY), false);
    assert.equal(state.effective.get(QUALITY)?.value, "1080p");
    assert.deepEqual(fake.requests.filter(r => r.method === "PUT" || r.method === "DELETE").map(r => r.path), ["PUT", "DELETE"].map(() => `/settings/values/${QUALITY}?scope=profile_device`));
    state.stop();
});

test("video seek intervals are numeric enum members, never nullable or coerced", () => {
    for (const key of [SEEK_BACK, SEEK_FORWARD]) {
        for (const value of [5, 10, 15, 30, 45, 60, 90]) assert.equal(decodeSettingValue(key, value), value);
        for (const value of [null, undefined, "15", 15.5, 20, false, true]) assert.throws(() => decodeSettingValue(key, value), String(value));
    }
});

test("device null, unfamiliar audio and profile-only seek retain distinct semantics", async () => {
    const { state, core, fakeSettings, fake } = await setup(true);
    const device = fakeSettings.device("p-owner", core.session.http.deviceId);
    fakeSettings.profile().set(AUDIO_KEY, "fr");
    fakeSettings.profile().set(BITRATE, 6000);
    device.set(AUDIO_KEY, null);
    await state.load();
    assert.deepEqual(state.stored(AUDIO_KEY), { isSet: true, value: null, revision: 7 });
    await state.save(AUDIO_KEY, null);
    assert.equal(fake.requests.filter(r => r.method === "DELETE" || r.method === "PUT").length, 0);
    await state.save(AUDIO_KEY, "yue-Hant-HK");
    assert.equal(device.get(AUDIO_KEY), "yue-Hant-HK");
    await state.load();
    assert.equal(state.stored(AUDIO_KEY)?.isSet && device.get(AUDIO_KEY), "yue-Hant-HK");
    await state.save(AUDIO_KEY, null);
    assert.equal(device.has(AUDIO_KEY), false);
    assert.equal(state.effective.get(AUDIO_KEY)?.value, "fr");
    await state.save(BITRATE, null);
    assert.equal(device.has(BITRATE), true);
    assert.equal(device.get(BITRATE), null);
    assert.equal(state.effective.get(BITRATE)?.value, null);
    await state.reset(BITRATE);
    assert.equal(device.has(BITRATE), false);
    assert.equal(state.effective.get(BITRATE)?.value, 6000);
    for (const key of [SEEK_BACK, SEEK_FORWARD]) {
        await state.save(key, 45);
        assert.equal(fakeSettings.profile().get(key), 45);
        assert.equal(device.has(key), false);
        await state.reset(key);
        assert.equal(fakeSettings.profile().has(key), false);
    }
    assert.equal(fakeSettings.profile().get(AUDIO_KEY), "fr");
    assert.equal(fakeSettings.profile().get(BITRATE), 6000);
    state.stop();
});

test("device scope requires capability as well as definition and single-key effective reads remain supported", async () => {
    const { state, fake, fakeSettings } = await setup(true);
    fakeSettings.supportsBatchedEffective = false;
    await state.load();
    assert.equal(state.scope(QUALITY), "profile_device");
    await state.save(QUALITY, "720p");
    assert.equal(state.error, undefined);
    fake.script("/settings/contract/capabilities", { status: 200, body: {
        api_version: 1, revision: "opaque-24", manifest_revision: 24, state: "available", allowed: true,
        scopes: ["profile"], supports_batched_effective: false,
    } });
    await state.load();
    assert.equal(state.scope(QUALITY), "profile");
    await state.save(QUALITY, "1080p");
    assert.equal(fakeSettings.profile().get(QUALITY), "1080p");
    assert.equal(state.effective.get(QUALITY)?.value, "720p");
    assert.equal(fake.requests.filter(r => r.method === "PUT").length, 2);
    state.stop();
});

test("device uncertain committed write serializes activation, reads before retry, and fences replacement", async () => {
    const { state, core, fakeSettings, fake, clock } = await setup(true);
    const device = fakeSettings.device("p-owner", core.session.http.deviceId);
    fakeSettings.profile().set(QUALITY, "1080p");
    const path = operations.settingsValues([QUALITY], "profile_device").path;
    const hold = fake.hold(path);
    fake.dropNextAnswer(`/settings/values/${QUALITY}?scope=profile_device`);
    const saving = state.save(QUALITY, "720p");
    while (!fake.requests.some(r => r.path === path)) await new Promise<void>(resolve => setImmediate(resolve));
    await state.save(QUALITY, "2160p");
    fake.script(path, problem(429, "rate_limited", "Wait", { "Retry-After": "1" }));
    hold.release();
    await saving;
    assert.equal(device.get(QUALITY), "720p");
    assert.equal(state.canRetry, true);
    assert.ok(state.error);
    await state.retry();
    assert.equal(fake.requests.filter(r => r.method === "PUT").length, 1);
    await clock.advance(1000);
    await state.retry();
    assert.equal(state.error, undefined);
    assert.equal(fake.requests.filter(r => r.method === "PUT").length, 1);
    const late = fake.hold(`/settings/values/${QUALITY}?scope=profile_device`, true);
    const next = state.save(QUALITY, "480p");
    while (fake.requests.filter(r => r.method === "PUT").length < 2) await new Promise<void>(resolve => setImmediate(resolve));
    core.profiles.clear();
    late.release();
    await next;
    assert.equal(state.loaded, false);
    assert.equal(state.device.size, 0);
    assert.equal(state.explicit.size, 0);
    assert.equal(fakeSettings.profile().get(QUALITY), "1080p");
});

test("Settings confirmed seek writes and DELETE resets feed fresh real controller directions", async () => {
    const { state, fake, fakeSettings, core, clock } = await setup();
    const server = new FakePlayback(fake);
    const avplay = new FakeAVPlay();
    let serial = 0;
    const controller = new PlaybackController({ session: core.session, avplay, clock, randomBytes: bytes => bytes.fill(++serial), device: { model: "S95C", appVersion: "0.1.0" }, exits: { onBack() {}, onEnd() {}, onError(error) { assert.fail(error.kind); } } });
    let view: PlaybackViewForSeek | undefined;
    controller.subscribe(next => { if (next.phase === "playing" || next.phase === "paused") view = next; });
    try {
        await state.save(SEEK_BACK, 15);
        await state.save(SEEK_FORWARD, 45);
        assert.equal(fakeSettings.profile().get(SEEK_BACK), 15);
        assert.equal(fakeSettings.profile().get(SEEK_FORWARD), 45);
        for (const [backward, forward] of [[15, 45], [10, 45], [10, 30]] as const) {
            if (backward === 10) await state.reset(SEEK_BACK);
            if (forward === 30) await state.reset(SEEK_FORWARD);
            controller.play({ contentId: "movie-1", fileId: "42", title: "Synthetic movie", startSeconds: 100 });
            await clock.advance(0);
            avplay.finishPrepare();
            avplay.finishSeek();
            avplay.tick(100000);
            assert.deepEqual(view?.seekIntervals, { backward, forward });
            controller.seekBy(-backward);
            assert.equal(avplay.calls[avplay.calls.length - 1], `seekTo ${(100 - backward) * 1000}`);
            avplay.finishSeek();
            avplay.tick(100000);
            controller.seekBy(forward);
            assert.equal(avplay.calls[avplay.calls.length - 1], `seekTo ${(100 + forward) * 1000}`);
            avplay.finishSeek();
            controller.back();
            await clock.advance(0);
        }
        assert.equal(server.sessions.size, 3);
        const writes = fake.requests.filter(r => r.path.startsWith("/settings/values/") && (r.method === "PUT" || r.method === "DELETE"));
        assert.deepEqual(writes.map(r => r.method), ["PUT", "PUT", "DELETE", "DELETE"]);
        assert.deepEqual(writes.slice(0, 2).map(r => r.body), [{ value: 15 }, { value: 45 }]);
    } finally { controller.destroy(); state.stop(); }
});

type PlaybackViewForSeek = { readonly seekIntervals?: { readonly backward: number; readonly forward: number } };

test("unsupported seek definitions never expose profile edits or request their values", async () => {
    for (const mode of ["revision8", "missing", "profile_client", "denied"] as const) {
        const { state, fake, fakeSettings } = await setup();
        if (mode === "revision8") fakeSettings.revision = 8;
        if (mode === "denied") fakeSettings.allowed = false;
        const contract = fixture("settings_contract_ok");
        assert.ok(Array.isArray(contract.definitions));
        contract.definitions = contract.definitions.flatMap(def => def.key !== SEEK_FORWARD ? [def] : mode === "missing" ? [] : mode === "profile_client" ? [{ ...def, allowed_scopes: ["profile_client"] }] : [def]);
        fake.script("/settings/contract", { status: 200, body: contract });
        const count = fake.requests.length;
        await state.load();
        assert.ok(!state.definitions.some(def => def.key === SEEK_BACK || def.key === SEEK_FORWARD));
        await state.save(SEEK_BACK, 15);
        await state.save(SEEK_FORWARD, 45);
        assert.equal(fake.requests.slice(count).filter(r => r.path.includes("player.video_skip")).length, 0, mode);
        state.stop();
    }
});

test("audiobook skip intervals are profile settings of their own, saved and reset apart from video's", async () => {
    for (const key of [AUDIOBOOK_BACK, AUDIOBOOK_FORWARD]) {
        for (const value of [5, 10, 15, 30, 45, 60, 90]) assert.equal(decodeSettingValue(key, value), value);
        for (const value of [null, undefined, "15", 15.5, 20, false]) assert.throws(() => decodeSettingValue(key, value), String(value));
    }
    const { state, fakeSettings } = await setup();
    assert.deepEqual([AUDIOBOOK_BACK, AUDIOBOOK_FORWARD].map(key => state.definitions.some(def => def.key === key)), [true, true]);
    assert.deepEqual([AUDIOBOOK_BACK, AUDIOBOOK_FORWARD].map(key => state.effective.get(key)?.value), [10, 30]);
    await state.save(AUDIOBOOK_BACK, 45);
    await state.save(AUDIOBOOK_FORWARD, 60);
    assert.deepEqual([fakeSettings.profile().get(AUDIOBOOK_BACK), fakeSettings.profile().get(AUDIOBOOK_FORWARD)], [45, 60]);
    assert.deepEqual([fakeSettings.profile().get(SEEK_BACK), fakeSettings.profile().get(SEEK_FORWARD)], [undefined, undefined], "video intervals stay untouched");
    await state.reset(AUDIOBOOK_BACK);
    assert.equal(state.effective.get(AUDIOBOOK_BACK)?.value, 10);
    assert.equal(state.effective.get(AUDIOBOOK_FORWARD)?.value, 60);
    state.stop();
});

test("audiobook skip definitions need revision 9, the profile scope and every choice, as video's do", async () => {
    for (const mode of ["revision8", "missing", "profile_client", "denied"] as const) {
        const { state, fake, fakeSettings } = await setup();
        if (mode === "revision8") fakeSettings.revision = 8;
        if (mode === "denied") fakeSettings.allowed = false;
        const contract = fixture("settings_contract_ok");
        assert.ok(Array.isArray(contract.definitions));
        contract.definitions = contract.definitions.flatMap(def => def.key !== AUDIOBOOK_FORWARD ? [def] : mode === "missing" ? [] : mode === "profile_client" ? [{ ...def, allowed_scopes: ["profile_client"] }] : [def]);
        fake.script("/settings/contract", { status: 200, body: contract });
        const count = fake.requests.length;
        await state.load();
        assert.ok(!state.definitions.some(def => def.key === AUDIOBOOK_BACK || def.key === AUDIOBOOK_FORWARD), mode);
        await state.save(AUDIOBOOK_BACK, 15);
        assert.equal(fake.requests.slice(count).filter(r => r.path.includes("player.audiobook_skip")).length, 0, mode);
        state.stop();
    }
});

test("each media kind's skip pair stands alone: a broken pair never hides the other", async () => {
    const pairs = [{ broken: [AUDIOBOOK_BACK, AUDIOBOOK_FORWARD], kept: [SEEK_BACK, SEEK_FORWARD] }, { broken: [SEEK_BACK, SEEK_FORWARD], kept: [AUDIOBOOK_BACK, AUDIOBOOK_FORWARD] }];
    for (const { broken, kept } of pairs) {
        for (const mode of ["missing", "profile_client"] as const) {
            const { state, fake } = await setup();
            const contract = fixture("settings_contract_ok");
            assert.ok(Array.isArray(contract.definitions));
            // Breaking the pair's forward key is enough: a skip key is offered only with its whole pair.
            contract.definitions = contract.definitions.flatMap(def => def.key !== broken[1] ? [def] : mode === "missing" ? [] : [{ ...def, allowed_scopes: ["profile_client"] }]);
            fake.script("/settings/contract", { status: 200, body: contract });
            await state.load();
            const offered = (key: SettingsKey): boolean => state.definitions.some(def => def.key === key);
            assert.deepEqual(broken.map(offered), [false, false], `${mode}: ${broken[0]} pair hidden`);
            assert.deepEqual(kept.map(offered), [true, true], `${mode}: ${kept[0]} pair stays`);
            state.stop();
        }
    }
});

test("subtitle brightness accepts only sparse range percentages from 10 through 100", () => {
    const key = "playback.subtitle_brightness";
    for (const levels of [{ hdr: 63 }, { sdr: 10, hdr: 100, dolbyVision: 41 }]) {
        assert.deepEqual(decodeSettingValue(key, levels), levels);
    }
    for (const value of [{}, null, [], { sdr: 9 }, { hdr: 101 }, { hdr: "70" }, { dolbyVision: 50.5 }, { sdr: 85, extra: 10 }]) {
        assert.throws(() => decodeSettingValue(key, value), WireError);
    }
});

test("brightness needs revision 32 and a definition, then uses the TV override", async () => {
    const { state, fakeSettings, fake, core } = await setup();
    const key = "playback.subtitle_brightness";
    for (const [revision, offered] of [[31, true], [32, false]] as const) {
        fakeSettings.revision = revision;
        fakeSettings.subtitleBrightness = offered;
        await state.load();
        assert.equal(state.definitions.some(def => def.key === key), false);
        await state.save(key, { sdr: 70 });
        assert.equal(fake.requests.some(request => request.path.includes(key)), false);
    }
    fakeSettings.subtitleBrightness = true;
    const profile = { hdr: 63, dolbyVision: 42 };
    fakeSettings.profile().set(key, profile);
    await state.load();
    assert.deepEqual(state.effective.get(key)?.value, profile);
    await state.setSubtitleDevice(true);
    const tv = fakeSettings.device("p-owner", core.session.http.deviceId);
    assert.deepEqual(tv.get(key), { ...profile, sdr: 100 }, "this TV receives all three effective levels");
    await state.save(key, { ...profile, sdr: 10 });
    assert.deepEqual(tv.get(key), { hdr: 63, dolbyVision: 42, sdr: 10 });
    assert.deepEqual(fakeSettings.profile().get(key), profile);
    await state.setSubtitleDevice(false);
    assert.equal(tv.has(key), false);
    assert.deepEqual(state.effective.get(key)?.value, profile);
});

test("a brightness retry recognises a confirmed write even if the Server reordered its members", async () => {
    const { state, fakeSettings, fake } = await setup();
    const key = "playback.subtitle_brightness";
    fakeSettings.revision = 32;
    fakeSettings.subtitleBrightness = true;
    await state.load();
    const path = "/settings/values/playback.subtitle_brightness?scope=profile";
    fake.script(path, { status: 200, body: {} });
    await state.save(key, { sdr: 50, hdr: 60, dolbyVision: 70 });
    assert.equal(state.canRetry, true);
    assert.deepEqual(state.effective.get(key)?.value, { sdr: 100, hdr: 100, dolbyVision: 100 });
    fakeSettings.profile().set(key, { dolbyVision: 70, hdr: 60, sdr: 50 });
    await state.retry();
    assert.equal(state.error, undefined);
    assert.equal(fake.requests.filter(request => request.method === "PUT" && request.path === path).length, 1);
});

async function subtitleSettings() {
    const h = await setup();
    h.fakeSettings.revision = 32;
    h.fakeSettings.remainingRows = true;
    h.fakeSettings.subtitleBrightness = true;
    h.fakeSettings.subtitleSync = true;
    await h.state.load();
    const device = h.fakeSettings.device("p-owner", h.core.session.http.deviceId);
    return { ...h, device };
}

test("one subtitle switch copies all offered values and clearing it reveals later Profile changes", async () => {
    const { state, fakeSettings, device } = await subtitleSettings();
    const appearance = { fontSize: "small", position: "top" };
    const brightness = { sdr: 70, hdr: 45, dolbyVision: 33 };
    fakeSettings.profile().set("playback.subtitle_appearance", appearance);
    fakeSettings.profile().set("playback.subtitle_brightness", brightness);
    fakeSettings.profile().set(SUBTITLE_SYNC_KEY, 350);
    await state.load();
    assert.equal(state.subtitleDeviceOverride, false);
    await state.setSubtitleDevice(true);
    assert.deepEqual(device.get("playback.subtitle_appearance"), appearance);
    assert.deepEqual(device.get("playback.subtitle_brightness"), brightness);
    assert.equal(device.get(SUBTITLE_SYNC_KEY), 350);
    assert.equal(state.subtitleDeviceOverride, true);
    fakeSettings.profile().set("playback.subtitle_appearance", { fontSize: "xxlarge" });
    fakeSettings.profile().set("playback.subtitle_brightness", { sdr: 20, hdr: 25 });
    fakeSettings.profile().set(SUBTITLE_SYNC_KEY, -200);
    await state.setSubtitleDevice(false);
    assert.equal(device.has("playback.subtitle_appearance"), false);
    assert.equal(device.has("playback.subtitle_brightness"), false);
    assert.equal(device.has(SUBTITLE_SYNC_KEY), false);
    assert.deepEqual(state.effective.get("playback.subtitle_appearance")?.value, { fontSize: "xxlarge" });
    assert.deepEqual(state.effective.get("playback.subtitle_brightness")?.value, { sdr: 20, hdr: 25 });
    assert.equal(state.effective.get(SUBTITLE_SYNC_KEY)?.value, -200);
    state.stop();
});

test("a style-only legacy subtitle override is completed before a brightness edit", async () => {
    const { state, fakeSettings, device } = await subtitleSettings();
    const appearance = { fontSize: "small" };
    const brightness = { sdr: 70, hdr: 45 };
    fakeSettings.profile().set("playback.subtitle_appearance", { fontSize: "large" });
    fakeSettings.profile().set("playback.subtitle_brightness", brightness);
    fakeSettings.profile().set(SUBTITLE_SYNC_KEY, 350);
    device.set("playback.subtitle_appearance", appearance);
    await state.load();
    assert.equal(state.subtitleDeviceOverride, true);
    assert.equal(device.size, 1, "opening Settings leaves a partial override untouched");
    await state.save("playback.subtitle_brightness", { sdr: 55, hdr: 40 });
    assert.equal(state.error, undefined);
    assert.deepEqual(device.get("playback.subtitle_appearance"), appearance);
    assert.deepEqual(device.get("playback.subtitle_brightness"), { sdr: 55, hdr: 40, dolbyVision: 100 });
    assert.equal(device.get(SUBTITLE_SYNC_KEY), 350);
    assert.deepEqual(fakeSettings.profile().get("playback.subtitle_brightness"), brightness);
    state.stop();
});

test("a subtitle switch retries after a middle write failure and uses a fresh Profile read", async () => {
    const { state, fakeSettings, fake, device } = await subtitleSettings();
    fakeSettings.profile().set("playback.subtitle_appearance", { fontSize: "small" });
    fakeSettings.profile().set("playback.subtitle_brightness", { sdr: 70, hdr: 45 });
    fakeSettings.profile().set(SUBTITLE_SYNC_KEY, 350);
    await state.load();
    fakeSettings.profile().set("playback.subtitle_appearance", { fontSize: "xxlarge" });
    fakeSettings.profile().set("playback.subtitle_brightness", { sdr: 60, hdr: 40 });
    fakeSettings.profile().set(SUBTITLE_SYNC_KEY, -250);
    const brightnessPath = "/settings/values/playback.subtitle_brightness?scope=profile_device";
    fake.script(brightnessPath, problem(503, "unavailable", "Unavailable"));
    await state.setSubtitleDevice(true);
    assert.equal(state.canRetry, true);
    assert.deepEqual(device.get("playback.subtitle_appearance"), { fontSize: "xxlarge" });
    assert.equal(device.has("playback.subtitle_brightness"), false);
    assert.equal(device.has(SUBTITLE_SYNC_KEY), false);
    await state.retry();
    assert.equal(state.error, undefined);
    assert.deepEqual(device.get("playback.subtitle_appearance"), { fontSize: "xxlarge" });
    assert.deepEqual(device.get("playback.subtitle_brightness"), { sdr: 60, hdr: 40, dolbyVision: 100 });
    assert.equal(device.get(SUBTITLE_SYNC_KEY), -250);
    state.stop();
});

test("clearing a TV override retries a partial delete and keeps the latest Profile brightness", async () => {
    const { state, fakeSettings, fake, device } = await subtitleSettings();
    const key = "playback.subtitle_brightness";
    fakeSettings.profile().set(key, { sdr: 45 });
    await state.setSubtitleDevice(true);
    fakeSettings.profile().set(key, { sdr: 35 });
    fake.script("/settings/values/playback.subtitle_brightness?scope=profile_device", problem(503, "unavailable", "Unavailable"));
    await state.setSubtitleDevice(false);
    assert.equal(state.canRetry, true);
    assert.equal(state.subtitleDeviceOverride, true);
    assert.equal(device.has("playback.subtitle_appearance"), false);
    assert.deepEqual(state.effective.get(key)?.value, { sdr: 45, hdr: 100, dolbyVision: 100 });
    await state.retry();
    assert.equal(state.error, undefined);
    assert.equal(state.subtitleDeviceOverride, false);
    assert.equal(device.size, 0);
    assert.deepEqual(state.effective.get(key)?.value, { sdr: 35 });
    assert.equal(fake.requests.filter(r => r.method === "DELETE" && r.path.includes("playback.subtitle_appearance")).length, 1);
    state.stop();
});

test("Reset Appearance restores style and brightness at the active scope, preserving timing and Dolby Vision", async () => {
    for (const local of [false, true]) {
        const { state, fakeSettings, device } = await subtitleSettings();
        const rows = local ? device : fakeSettings.profile();
        rows.set("playback.subtitle_appearance", { fontSize: "large" });
        rows.set("playback.subtitle_brightness", { sdr: 30, hdr: 45, dolbyVision: 68 });
        rows.set(SUBTITLE_SYNC_KEY, 550);
        await state.load();
        await state.resetSubtitleStyle();
        assert.equal(state.error, undefined);
        assert.deepEqual(rows.get("playback.subtitle_appearance"), DEFAULT_APPEARANCE);
        assert.deepEqual(rows.get("playback.subtitle_brightness"), { sdr: 100, hdr: 100, dolbyVision: 68 });
        assert.equal(rows.get(SUBTITLE_SYNC_KEY), 550);
        assert.equal((local ? fakeSettings.profile() : device).size, 0);
        state.stop();
    }
});

test("Reset Appearance keeps the Profile's timing on a TV that saved only its style", async () => {
    const { state, fakeSettings, device } = await subtitleSettings();
    fakeSettings.profile().set(SUBTITLE_SYNC_KEY, 350);
    device.set("playback.subtitle_appearance", { fontSize: "large" });
    await state.load();
    await state.resetSubtitleStyle();
    assert.equal(state.error, undefined);
    assert.equal(device.get(SUBTITLE_SYNC_KEY), 350);
    assert.deepEqual(device.get("playback.subtitle_appearance"), DEFAULT_APPEARANCE);
    state.stop();
});

test("Profile-only brightness stays on the Profile while the TV keeps style and timing", async () => {
    const { state, fakeSettings, device } = await subtitleSettings();
    fakeSettings.brightnessScopes = ["profile"];
    device.set("playback.subtitle_appearance", { fontSize: "large" });
    await state.load();
    await state.save("playback.subtitle_brightness", { sdr: 45, hdr: 30 });
    assert.equal(state.error, undefined);
    assert.deepEqual(fakeSettings.profile().get("playback.subtitle_brightness"), { sdr: 45, hdr: 30 });
    assert.equal(device.has("playback.subtitle_brightness"), false);
    assert.equal(device.get(SUBTITLE_SYNC_KEY), 0);
    state.stop();
});

test("a timing row alone does not turn the switch on or change on opening Settings", async () => {
    const { state, device } = await subtitleSettings();
    device.set(SUBTITLE_SYNC_KEY, 850);
    await state.load();
    assert.equal(state.subtitleDeviceOverride, false);
    assert.equal(device.get(SUBTITLE_SYNC_KEY), 850);
    state.stop();
});

test("subtitle timing stays out of the unified Settings switch on an older server", async () => {
    const { state, fakeSettings, core } = await setup();
    fakeSettings.revision = 18;
    fakeSettings.remainingRows = true;
    fakeSettings.subtitleSync = true;
    await state.load();
    assert.equal(state.subtitleDeviceKeys().includes(SUBTITLE_SYNC_KEY), false);
    assert.equal(state.subtitleDeviceKeys().includes("playback.subtitle_appearance"), true);
    const rows = fakeSettings.device("p-owner", core.session.http.deviceId);
    rows.set(SUBTITLE_SYNC_KEY, 640);
    await state.setSubtitleDevice(true);
    assert.equal(state.error, undefined);
    assert.equal(rows.get(SUBTITLE_SYNC_KEY), 640);
    await state.setSubtitleDevice(false);
    assert.equal(state.error, undefined);
    assert.equal(rows.get(SUBTITLE_SYNC_KEY), 640);
    state.stop();
});

test("profile quality and bitrate are discovered from the supported manifest", () => {
    const keys = decodeSettingsContract(fixture("settings_contract_ok")).definitions.filter(def => def.profile).map(def => def.key);
    assert.ok(keys.includes(QUALITY), "preferred quality must be a supported profile control");
    assert.ok(keys.includes(BITRATE), "maximum bitrate must be a supported profile control");
});

test("quality reads preserve legacy strings and bitrate rejects coercion, missing values and invalid bounds", () => {
    for (const value of ["auto", "480p", "720p", "1080p", "2160p", "original", "future-quality"]) assert.equal(decodeSettingValue(QUALITY, value), value);
    for (const value of [null, 100, 6000, 200000]) assert.equal(decodeSettingValue(BITRATE, value), value);
    for (const value of [undefined, "", "100", 0, 99, 200001, 100.5, NaN, Infinity, false]) assert.throws(() => decodeSettingValue(BITRATE, value), String(value));
    for (const value of [null, "", " ", 720]) assert.throws(() => decodeSettingValue(QUALITY, value));
    assert.throws(() => decodeEffectiveSettings([BITRATE], { items: [{ key: BITRATE, source: "default", definition_revision: 24 }], revision: 24 }));
});

test("quality/cap discovery excludes incompatible schemas, platform aliases and unsupported profile scopes", async () => {
    for (const key of [QUALITY, BITRATE]) {
        for (const change of [
            { platforms: ["tvOS"] }, { platforms: ["tv"] }, { allowed_scopes: ["profile_device"] },
            { persistence: "client_local" }, { value_schema: { type: "string", nullable: true } }, { recommended_control: "unknown" },
        ]) {
            const contract = fixture("settings_contract_ok");
            assert.ok(Array.isArray(contract.definitions));
            contract.definitions = contract.definitions.map(def => def.key === key ? { ...def, ...change } : def);
            const supported = decodeSettingsContract(contract).definitions.filter(def => def.profile);
            assert.ok(!supported.some(def => def.key === key), JSON.stringify(change));
        }
    }
    const { state, fake, fakeSettings } = await setup();
    const contract = fixture("settings_contract_ok");
    contract.revision = fakeSettings.revision;
    assert.ok(Array.isArray(contract.definitions));
    contract.definitions = contract.definitions.map(def => def.key === QUALITY || def.key === BITRATE ? { ...def, introduced_in: 25 } : def);
    fake.script("/settings/contract", { status: 200, body: contract });
    const count = fake.requests.length;
    await state.load();
    assert.equal(state.loaded, true);
    assert.ok(!state.definitions.some(def => def.key === QUALITY || def.key === BITRATE));
    assert.ok(fake.requests.slice(count).filter(r => r.path.startsWith("/settings/values")).every(r => !r.path.includes(QUALITY) && !r.path.includes(BITRATE)));
    state.stop();
});

test("PIN-authorised quality writes capture proof and ignore answers after profile replacement", async () => {
    const { state, core, fake, fakeSettings, clock } = await setup();
    state.stop();
    const profiles = await core.profiles.list();
    const kid = profiles.find(profile => profile.id === "p-kid");
    const owner = profiles.find(profile => profile.id === "p-owner");
    assert.ok(kid && owner);
    core.profiles.select(kid);
    assert.deepEqual(await core.profiles.verifyPin(kid.id, "2468"), { status: "verified" });
    const next = new SettingsState(core.session, () => undefined, clock);
    await next.load();
    const hold = fake.hold(`/settings/values/${QUALITY}`, true);
    const saving = next.save(QUALITY, "1080p");
    while (!fake.requests.some(r => r.method === "PUT")) await new Promise<void>(resolve => setImmediate(resolve));
    const write = fake.requests.find(r => r.method === "PUT");
    assert.equal(write?.headers["x-profile-id"], kid.id);
    assert.ok(write?.headers["x-profile-token"]);
    core.profiles.select(owner);
    hold.release();
    await saving;
    assert.equal(next.loaded, false);
    assert.equal(next.explicit.size, 0);
    assert.equal(next.effective.size, 0);
    assert.equal(fakeSettings.profile(kid.id).get(QUALITY), "1080p");
    assert.equal(fakeSettings.profile(owner.id).has(QUALITY), false);
    assert.equal(fake.requests.filter(r => r.method === "PUT").length, 1);
});

test("profile defaults keep explicit null/reset separate from device overrides and never rewrite legacy reads", async () => {
    const { state, fakeSettings, fake, core } = await setup();
    fakeSettings.profile().set(QUALITY, "original");
    fakeSettings.overrides.set(QUALITY, "480p");
    fakeSettings.overrides.set(BITRATE, 1500);
    await state.load();
    assert.equal(state.explicit.get(QUALITY)?.isSet, true);
    assert.equal(fake.requests.filter(r => r.method === "PUT").length, 0);
    await state.save(QUALITY, "2160p");
    await state.save(BITRATE, null);
    assert.deepEqual(state.explicit.get(BITRATE), { isSet: true, value: null, revision: 7 });
    assert.equal(state.effective.get(BITRATE)?.value, 1500);
    await state.reset(BITRATE);
    await state.reset(QUALITY);
    assert.equal(state.explicit.get(BITRATE)?.isSet, false);
    assert.equal(state.explicit.get(QUALITY)?.isSet, false);
    assert.equal(state.effective.get(QUALITY)?.source, "profile_device");
    assert.equal(fakeSettings.overrides.get(QUALITY), "480p");
    assert.equal(fakeSettings.overrides.get(BITRATE), 1500);
    const writes = fake.requests.filter(r => r.method === "PUT" || r.method === "DELETE");
    assert.equal(writes.length, 4);
    assert.deepEqual(writes.map(r => r.path), [QUALITY, BITRATE, BITRATE, QUALITY].map(key => `/settings/values/${key}?scope=profile`));
    for (const request of writes) {
        assert.equal(request.headers["x-profile-id"], core.session.activeProfile?.id);
        assert.ok(request.headers.authorization);
        assert.equal(request.headers["x-silo-device-id"], fake.requests.find(r => r.path === "/settings/contract/capabilities")?.headers["x-silo-device-id"]);
        assert.equal(request.headers["x-silo-client-family"], undefined);
    }
    state.stop();
});

test("quality/cap/seek lost write answers and failed readback reconcile on Retry without duplicate mutation", async () => {
    for (const [key, value] of [[QUALITY, "720p"], [BITRATE, 6000], [SEEK_BACK, 15], [SEEK_FORWARD, 45]] as const) {
        const { state, fake, clock } = await setup();
        fake.dropNextAnswer(`/settings/values/${key}?scope=profile`);
        const hold = fake.hold(operations.settingsValues([key]).path);
        const saving = state.save(key, value);
        while (!fake.requests.some(r => r.path === operations.settingsValues([key]).path)) await new Promise<void>(resolve => setImmediate(resolve));
        fake.script(operations.settingsValues([key]).path, problem(429, "rate_limited", "Wait", { "Retry-After": "1" }));
        hold.release();
        await saving;
        assert.ok(state.error);
        assert.equal(state.canRetry, true);
        assert.equal(fake.requests.filter(r => r.method === "PUT").length, 1);
        await clock.advance(1000);
        await state.retry();
        assert.equal(state.error, undefined);
        assert.deepEqual(state.explicit.get(key), { isSet: true, value, revision: 7 });
        assert.equal(fake.requests.filter(r => r.method === "PUT").length, 1);
        state.stop();
    }
});

test("seek resets reconcile lost DELETE replies and Retry reads before any repeated write", async () => {
    for (const key of [SEEK_BACK, SEEK_FORWARD]) {
        const { state, fake, fakeSettings, clock } = await setup();
        await state.save(key, 45);
        fake.dropNextAnswer(`/settings/values/${key}?scope=profile`);
        const hold = fake.hold(operations.settingsValues([key]).path);
        const resetting = state.reset(key);
        await clock.advance(0);
        fake.script(operations.settingsValues([key]).path, problem(429, "rate_limited", "Wait", { "Retry-After": "1" }));
        hold.release();
        await resetting;
        assert.ok(state.error);
        assert.equal(state.canRetry, true);
        assert.equal(fakeSettings.profile().has(key), false);
        assert.equal(fake.requests.filter(r => r.method === "DELETE").length, 1);
        const requests = fake.requests.length;
        await state.retry();
        assert.equal(fake.requests.length, requests, "Retry-After locks requests");
        await clock.advance(1000);
        await state.retry();
        assert.equal(state.error, undefined);
        assert.equal(state.explicit.get(key)?.isSet, false);
        assert.equal(state.effective.get(key)?.value, key === SEEK_BACK ? 10 : 30);
        assert.equal(fake.requests.filter(r => r.method === "DELETE").length, 1);
        state.stop();
    }
});

test("seek refusal preserves confirmed pair and profile replacement fences an old save", async () => {
    const { state, fake, fakeSettings, core, clock } = await setup();
    await state.save(SEEK_BACK, 15);
    await state.save(SEEK_FORWARD, 45);
    fake.script(`/settings/values/${SEEK_BACK}?scope=profile`, problem(422, "validation_failed", "Refused"));
    await state.save(SEEK_BACK, 60);
    assert.ok(state.error);
    assert.equal(state.effective.get(SEEK_BACK)?.value, 15);
    assert.equal(state.effective.get(SEEK_FORWARD)?.value, 45);
    await state.load();
    const hold = fake.hold(`/settings/values/${SEEK_FORWARD}?scope=profile`, true);
    const saving = state.save(SEEK_FORWARD, 60);
    await clock.advance(0);
    core.profiles.clear();
    hold.release();
    await saving;
    assert.equal(state.loaded, false);
    assert.equal(state.explicit.size, 0);
    assert.equal(state.effective.size, 0);
    assert.equal(fakeSettings.profile().get(SEEK_BACK), 15);
});

test("Settings confirmed profile writes feed every new real PlaybackController start", async () => {
    const { state, fake, fakeSettings, core, clock } = await setup();
    const server = new FakePlayback(fake);
    const avplay = new FakeAVPlay();
    let serial = 0;
    const controller = new PlaybackController({ session: core.session, avplay, clock, randomBytes: bytes => bytes.fill(++serial), device: { model: "S95C", appVersion: "0.1.0" }, exits: { onBack() {}, onEnd() {}, onError(error) { assert.fail(error.kind); } } });
    try {
        for (const [quality, cap] of [["720p", 4321], ["2160p", 200000], ["auto", null]] as const) {
            await state.save(QUALITY, quality);
            await state.save(BITRATE, cap);
            assert.equal(state.error, undefined);
            assert.equal(fakeSettings.profile().get(QUALITY), quality);
            assert.equal(state.effective.get(BITRATE)?.value, cap);
            controller.play({ contentId: "movie-1", fileId: "42", title: "Synthetic movie", startSeconds: 0 });
            await clock.advance(0);
            const starts = fake.requests.filter(r => r.path === "/playback/start");
            const request = starts[starts.length - 1];
            assert.equal(request?.body?.quality_preference, quality);
            assert.equal(request?.body?.bandwidth_cap_kbps, cap ?? undefined);
            assert.equal(Object.prototype.hasOwnProperty.call(request?.body ?? {}, "bandwidth_cap_kbps"), cap !== null);
            controller.back();
            await clock.advance(0);
        }
        assert.equal(server.sessions.size, 3);
    } finally { controller.destroy(); state.stop(); }
});

test("the hidden-library editor can request hidden libraries explicitly", () => {
    const request = Reflect.apply(operations.listUserLibraries, undefined, [true]);
    assert.equal(request.path, "/user/libraries?include_hidden=true");
    assert.equal(operations.listUserLibraries().path, "/user/libraries");
});

async function setup(deviceScope = false, hdrRows = false) {
    const harness = await connected();
    await signIn(harness);
    harness.fake.catalog = new FakeCatalog();
    const fake = new FakeSettings(harness.fake);
    fake.devicePlayback = deviceScope;
    fake.hdrRows = hdrRows;
    const profile = (await harness.core.profiles.list())[0];
    assert.ok(profile);
    harness.core.profiles.select(profile);
    const state = new SettingsState(harness.core.session, () => undefined, harness.clock);
    await state.load();
    return { ...harness, fakeSettings: fake, state };
}

test("Show Advisory Age refresh respects support, newer reads, saves and Profile authority", async () => {
    const { state, fake, fakeSettings, core } = await setup();
    const path = `/settings/values/effective?keys=${ADVISORY_KEY}`;
    const value = () => state.effective.get(ADVISORY_KEY)?.value;
    const before = fake.requests.length;
    await state.refreshAdvisoryAge();
    assert.equal(fake.requests.length, before, "unsupported switch");
    fakeSettings.remainingRows = true;
    await state.load();
    const profile = fakeSettings.profile();
    const old = fake.hold(path);
    const first = state.refreshAdvisoryAge();
    await settle();
    assert.equal(fake.heldReplies, 1);
    assert.equal(state.busy, false);
    profile.set(ADVISORY_KEY, true);
    const start = fake.requests.length;
    await state.refreshAdvisoryAge();
    assert.deepEqual(fake.requests.slice(start).map(r => [r.path, r.headers["x-profile-id"]]), [[path, "p-owner"]]);
    old.release();
    await first;
    assert.equal(value(), true);

    const stale = fake.hold(path);
    const read = state.refreshAdvisoryAge();
    await settle();
    const put = fake.hold(`/settings/values/${ADVISORY_KEY}`);
    const save = state.save(ADVISORY_KEY, false);
    await settle();
    assert.equal(fake.heldReplies, 2);
    const during = fake.requests.length;
    await state.refreshAdvisoryAge();
    assert.equal(fake.requests.length, during, "a pending save owns the switch");
    put.release();
    await save;
    assert.equal(value(), false);
    stale.release();
    await read;
    assert.equal(value(), false, "the completed save wins");

    const late = fake.hold(path, true);
    const last = state.refreshAdvisoryAge();
    await settle();
    assert.equal(fake.heldReplies, 1);
    core.profiles.clear();
    late.release();
    await last;
    assert.equal(value(), undefined);
});

test("Show Advisory Age failures name the switch in the active language and never show server text", async () => {
    const { state, fake, fakeSettings } = await setup();
    try {
        fakeSettings.remainingRows = true;
        await state.load();
        const path = `/settings/values/${ADVISORY_KEY}?scope=profile`;
        fake.script(path, problem(403, "forbidden", "Private profile detail"));
        await state.save(ADVISORY_KEY, true);
        assert.equal(state.error, "The server didn't save Show Advisory Age. Try again.");
        assert.equal(state.canRetry, false);
        registerSourceCatalogs();
        setAppLanguage("de");
        assert.equal(state.error, "Der Server hat „Altersempfehlung anzeigen“ nicht gespeichert. Versuche es erneut.");
        setAppLanguage("ar");
        assert.equal(state.error, "لم يحفظ الخادم «عرض العمر الموصى به». حاول مرة أخرى.");
        await state.retry();
        assert.equal(state.error, undefined);
        assert.deepEqual(fake.paths().filter(entry => entry.startsWith("PUT ")), [`PUT ${path}`]);
    } finally { setAppLanguage(null); state.stop(); }
});

test("Appearance save failures distinguish unsupported settings from rejected scopes", async () => {
    const scopeDenied = (): ReturnType<typeof problem> => {
        const reply = problem(422, "validation_failed", "Private server detail");
        return { ...reply, body: { ...(reply.body as Record<string, unknown>), errors: [{ location: "query.scope", code: "not_allowed" }] } };
    };
    const cases = [
        {
            name: "advisory 404",
            key: ADVISORY_KEY,
            value: true,
            path: `/settings/values/${ADVISORY_KEY}?scope=profile`,
            reply: problem(404, "not_found", "Private server detail"),
            expected: "This server can't save Show Advisory Age.",
        },
        {
            name: "advisory scope denial",
            key: ADVISORY_KEY,
            value: true,
            path: `/settings/values/${ADVISORY_KEY}?scope=profile`,
            reply: scopeDenied(),
            expected: "The server didn't save Show Advisory Age. Try again.",
        },
        {
            name: "title art scope denial",
            key: TITLE_ART_KEY,
            value: false,
            path: `/settings/values/${TITLE_ART_KEY}?scope=profile_device`,
            reply: scopeDenied(),
            expected: "This server can't save the title art setting.",
        },
    ] as const;
    for (const current of cases) {
        const { state, fake, fakeSettings } = await setup();
        try {
            fakeSettings.remainingRows = true;
            await state.load();
            fake.script(current.path, current.reply);
            await state.save(current.key, current.value);
            assert.equal(state.error, current.expected, current.name);
        } finally { state.stop(); }
    }
});

test("settings boundaries retain unfamiliar language tags and reject unsafe library IDs", () => {
    for (const value of [null, "en-AU", "x-silo-original", "original", "Original", "yue-Hant-HK", "de-CH-1901"]) assert.equal(decodeSettingValue(AUDIO_KEY, value), value);
    for (const value of ["", "English", "originals", "English language", "en_US", "de-1901-1901", "en-u-ca-gregory-u-nu-latn", [], false]) assert.throws(() => decodeSettingValue(AUDIO_KEY, value));
    for (const key of ["playback.subtitle_language", "catalog.metadata_language", "ui.app_language"] as const) assert.throws(() => decodeSettingValue(key, "original"), WireError);
    for (const value of [["12"], [0], [-1], [12, 12], [1.1], [Number.MAX_SAFE_INTEGER + 1]]) assert.throws(() => decodeSettingValue(HIDDEN_KEY, value));
    assert.equal(numericLibraryId("12"), 12);
    for (const id of ["12x", "0", "01", "1e2", "9007199254740993"]) assert.throws(() => numericLibraryId(id));
});

test("audio labels follow the negotiated revision and the displayed language", async () => {
    const { state, fakeSettings, fake } = await setup();
    registerSourceCatalogs();
    fakeSettings.revision = 39;
    try {
        for (const revision of [8, 9, 34, 35, 39]) {
            fake.script("/settings/contract/capabilities", { status: 200, body: {
                api_version: 1, revision: "opaque", manifest_revision: revision, state: "available", allowed: true,
                scopes: ["profile", "profile_device"], supports_batched_effective: true,
            } });
            await state.load();
            assert.equal(state.error, undefined);
            setAppLanguage("en");
            assert.equal(state.audioLabel(null), revision < 35 ? "No preference" : "Original language");
            assert.equal(state.audioOptions.filter(value => state.audioLabel(value) === "Original language").length, revision < 9 ? 0 : 1);
            setAppLanguage("es");
            assert.equal(state.audioLabel(null), revision < 35 ? "Sin preferencia" : "Idioma original");
            for (const alias of ["x-silo-original", "original"]) assert.equal(state.audioLabel(alias), "Idioma original");
        }
    } finally {
        setAppLanguage(null);
        state.stop();
    }
});

test("audio choices merge original-language aliases from revision 35 and retain unfamiliar tags in both scopes", async () => {
    for (const deviceScope of [false, true]) {
        const { state, core, fakeSettings, fake } = await setup(deviceScope);
        const rows = deviceScope ? fakeSettings.device("p-owner", core.session.http.deviceId) : fakeSettings.profile();
        fakeSettings.audioSuggestions = ["original", "x-silo-original", "X-Silo-Original", "is", "is"];
        for (const revision of [35, 34]) {
            fakeSettings.revision = revision;
            for (const value of [null, "x-silo-original", "original", "yue-Hant-HK"]) {
                rows.set(AUDIO_KEY, value);
                await state.load();
                assert.equal(state.error, undefined);
                assert.deepEqual(state.stored(AUDIO_KEY), { isSet: true, value, revision: 7 });
                const options = state.audioOptions;
                const labels = options.map(option => state.audioLabel(option));
                assert.equal(labels.filter(label => label === "Original language").length, 1);
                assert.equal(labels.includes("No preference"), revision === 34 && (!deviceScope || value === null));
                assert.equal(labels.filter(label => label === "is").length, 1);
                assert.ok(options.includes("fr"));
                const selected = value === "yue-Hant-HK" ? value : value === null && revision === 34 ? "No preference" : "Original language";
                const effective = state.effective.get(AUDIO_KEY);
                assert.ok(effective);
                assert.equal(state.audioLabel(effective.value), selected);
                assert.ok(state.audioSelection !== undefined && options.includes(state.audioSelection));
                assert.equal(state.audioLabel(state.audioSelection), selected);
            }
        }
        assert.equal(fake.requests.filter(r => r.method === "PUT" || r.method === "DELETE").length, 0);
        state.stop();
    }
});

test("a stored original-language alias remains selectable before revision 9", async () => {
    const { state, core, fakeSettings } = await setup(true);
    fakeSettings.revision = 8;
    fakeSettings.device("p-owner", core.session.http.deviceId).set(AUDIO_KEY, "original");
    await state.load();
    assert.equal(state.audioSelection, "x-silo-original");
    assert.deepEqual(state.audioOptions.filter(value => state.audioLabel(value) === "Original language"), ["x-silo-original"]);
    state.stop();
});

test("profile-scope audio selection follows an inherited effective language", async () => {
    const { state, fakeSettings } = await setup();
    fakeSettings.overrides.set(AUDIO_KEY, "fr");
    await state.load();
    assert.deepEqual(state.stored(AUDIO_KEY), { isSet: false });
    assert.equal(state.audioSelection, "fr");
    state.stop();
});

test("an unlisted Profile language stays inherited and only joins this TV's choices from revision 35", async () => {
    const { state, fakeSettings } = await setup(true);
    fakeSettings.profile().set(AUDIO_KEY, "yue-Hant-HK");
    for (const revision of [34, 35]) {
        fakeSettings.revision = revision;
        await state.load();
        assert.equal(state.error, undefined);
        assert.equal(state.audioSelection, undefined);
        assert.equal(state.effective.get(AUDIO_KEY)?.value, "yue-Hant-HK");
        assert.equal(state.audioOptions.includes("yue-Hant-HK"), revision === 35);
    }
    state.stop();
});

test("choosing Original language on this TV overrides the Profile until Use Profile Setting clears it", async () => {
    const { state, fakeSettings, fake } = await setup(true);
    fakeSettings.revision = 35;
    fakeSettings.profile().set(AUDIO_KEY, "fr");
    await state.load();
    assert.equal(state.audioSelection, undefined);
    assert.equal(state.effective.get(AUDIO_KEY)?.value, "fr");
    const original = state.audioOptions.find(value => state.audioLabel(value) === "Original language");
    assert.ok(original !== undefined);
    await state.save(AUDIO_KEY, original);
    assert.equal(state.error, undefined);
    await state.load();
    assert.deepEqual(state.stored(AUDIO_KEY), { isSet: true, value: "x-silo-original", revision: 7 });
    assert.equal(state.audioSelection, original);
    assert.equal(state.effective.get(AUDIO_KEY)?.value, "x-silo-original");
    await state.reset(AUDIO_KEY);
    await state.load();
    assert.equal(state.stored(AUDIO_KEY)?.isSet, false);
    assert.equal(state.audioSelection, undefined);
    assert.equal(state.effective.get(AUDIO_KEY)?.value, "fr");
    const path = "/settings/values/playback.audio_language?scope=profile_device";
    assert.deepEqual(fake.requests.filter(r => r.method === "PUT" || r.method === "DELETE").map(r => [r.method, r.path, r.body]), [
        ["PUT", path, { value: "x-silo-original" }], ["DELETE", path, undefined],
    ]);
    state.stop();
});

test("profile null is explicit, reset removes only the profile row, effective override remains", async () => {
    const { state, fakeSettings, core, fake } = await setup();
    fakeSettings.overrides.set(AUDIO_KEY, "fr");
    await state.load();
    assert.equal(state.explicit.get(AUDIO_KEY)?.isSet, false);
    assert.equal(state.effective.get(AUDIO_KEY)?.value, "fr");
    await state.save(AUDIO_KEY, null);
    assert.deepEqual(state.explicit.get(AUDIO_KEY), { isSet: true, value: null, revision: 7 });
    assert.equal(state.effective.get(AUDIO_KEY)?.value, "fr");
    await state.reset(AUDIO_KEY);
    assert.equal(state.explicit.get(AUDIO_KEY)?.isSet, false);
    assert.equal(state.effective.get(AUDIO_KEY)?.source, "profile_device");
    assert.equal(fakeSettings.overrides.get(AUDIO_KEY), "fr");
    const put = fake.requests.find(request => request.method === "PUT");
    assert.deepEqual(put?.body, { value: null });
    assert.equal(put?.headers["x-profile-id"], core.session.activeProfile?.id);
    assert.equal(put?.headers["x-silo-client-family"], undefined);
    assert.ok(fake.requests.some(request => request.path === operations.settingsValues(SETTINGS_KEYS.filter(key => state.definitions.some(def => def.key === key))).path));
    state.stop();
});

test("uiCustomizationMessage reflects server UI customization capability gates", async () => {
    for (const mode of ["supported", "revision4", "no_tv_family", "no_batch", "no_shortcuts", "no_client_scope", "missing_definition"] as const) {
        const { state, fakeSettings } = await setup();
        fakeSettings.remainingRows = mode !== "missing_definition";
        if (mode === "revision4") fakeSettings.revision = 4;
        if (mode === "no_tv_family") fakeSettings.clientFamilies = ["mobile"];
        if (mode === "no_batch") fakeSettings.supportsBatchedEffective = false;
        if (mode === "no_shortcuts") fakeSettings.supportsAtomicShortcuts = false;
        if (mode === "no_client_scope") fakeSettings.scopes = ["profile", "profile_device"];
        await state.load();
        assert.equal(state.error, undefined);
        assert.equal(
            state.uiCustomizationMessage,
            mode === "supported" ? undefined : "Update this Silo server to use synced interface settings.",
            mode,
        );
        assert.equal(state.definitions.some(def => def.key === "ui.card_presentation"), mode === "supported", mode);
        state.stop();
    }
});

test("already-achieved metadata edits invalidate catalogs without another write", async () => {
    for (const reset of [false, true]) {
        const { state, fakeSettings, fake } = await setup();
        fakeSettings.remainingRows = true;
        fakeSettings.profile().set("catalog.metadata_language", "en");
        await state.load();
        if (reset) fakeSettings.profile().delete("catalog.metadata_language");
        else fakeSettings.profile().set("catalog.metadata_language", "fr");
        if (reset) await state.reset("catalog.metadata_language");
        else await state.save("catalog.metadata_language", "fr");
        assert.equal(state.error, undefined);
        assert.equal(fake.requests.filter(request => request.method === "PUT" || request.method === "DELETE").length, 0);
        assert.equal(state.hiddenChanged, true);
        state.stop();
    }
});

test("hidden edits rebase on explicit scope, preserve inaccessible IDs and serialize edits", async () => {
    const { state, fakeSettings, fake } = await setup();
    fakeSettings.profile().set(HIDDEN_KEY, [15, 999]);
    await state.load();
    fakeSettings.profile().set(HIDDEN_KEY, [15, 999, 888]);
    const hold = fake.hold(`/settings/values/${HIDDEN_KEY}`);
    const saving = state.setHidden("12", true);
    await new Promise<void>(resolve => setImmediate(resolve));
    await state.save(AUDIO_KEY, "en");
    assert.equal(fake.requests.filter(request => request.method === "PUT").length, 1);
    hold.release();
    await saving;
    assert.deepEqual(fakeSettings.profile().get(HIDDEN_KEY), [15, 999, 888, 12]);
    assert.equal(state.hiddenChanged, true);
    assert.ok(fake.requests.some(request => request.path === "/user/libraries?include_hidden=true"));
    state.stop();
});

test("a lost PUT/DELETE answer reconciles the explicit scope without a second write", async () => {
    const { state, fake, fakeSettings } = await setup();
    const path = `/settings/values/${AUDIO_KEY}?scope=profile`;
    fake.dropNextAnswer(path);
    await state.save(AUDIO_KEY, "en-AU");
    assert.equal(state.error, undefined);
    assert.equal(fakeSettings.profile().get(AUDIO_KEY), "en-AU");
    fake.dropNextAnswer(path);
    await state.reset(AUDIO_KEY);
    assert.equal(state.error, undefined);
    assert.equal(state.explicit.get(AUDIO_KEY)?.isSet, false);
    assert.equal(fake.requests.filter(request => request.method === "PUT").length, 1);
    assert.equal(fake.requests.filter(request => request.method === "DELETE").length, 1);
    state.stop();
});

test("refusals retain confirmed values, constraints stay visible and authority clears old data", async () => {
    const { state, fake, fakeSettings, core } = await setup();
    fakeSettings.profile().set(AUDIO_KEY, "en-AU");
    fakeSettings.constrained = true;
    await state.load();
    fake.script(`/settings/values/${AUDIO_KEY}?scope=profile`, problem(422, "validation_failed", "Invalid value"));
    await state.save(AUDIO_KEY, "fr");
    assert.ok(state.error);
    assert.equal(state.canRetry, false);
    assert.equal(state.effective.get(AUDIO_KEY)?.constrained, true);
    const stored = state.explicit.get(AUDIO_KEY);
    assert.equal(stored?.isSet && stored.value, "en-AU");
    core.profiles.clear();
    assert.equal(state.explicit.size, 0);
    assert.equal(state.libraries.length, 0);
    await state.save(AUDIO_KEY, "de");
    assert.equal(fake.requests.filter(request => request.method === "PUT").length, 1);
});

test("retry reconciles a committed write whose readback failed before sending anything else", async () => {
    const { state, fake, clock } = await setup();
    const hold = fake.hold(`/settings/values/${AUDIO_KEY}`);
    const saving = state.save(AUDIO_KEY, "en-AU");
    while (!fake.requests.some(request => request.method === "PUT")) await new Promise<void>(resolve => setImmediate(resolve));
    fake.script(operations.settingsValues([AUDIO_KEY]).path, problem(429, "rate_limited", "Wait", { "Retry-After": "5" }));
    hold.release();
    await saving;
    assert.ok(state.error?.includes("5 seconds"));
    assert.equal(state.canRetry, true);
    const count = fake.requests.length;
    await clock.advance(5000);
    await state.save(HIDDEN_KEY, null);
    assert.equal(fake.requests.length, count, "another setting waits for the uncertain edit to reconcile");
    fake.script(operations.settingsValues([AUDIO_KEY]).path, problem(429, "rate_limited", "Wait", { "Retry-After": "5" }));
    await state.retry();
    const delayed = fake.requests.length;
    await state.retry();
    assert.equal(fake.requests.length, delayed, "Retry-After prevents early requests");
    await clock.advance(5000);
    await state.retry();
    assert.equal(state.error, undefined);
    assert.equal(fake.requests.filter(request => request.method === "PUT").length, 1);
    state.stop();
});

test("late profile answers are discarded, and unsupported discovery never fetches values", async () => {
    const { state, fake, core, fakeSettings } = await setup();
    const hold = fake.hold("/settings/values", true);
    const loading = state.load();
    while (!state.busy) await new Promise<void>(resolve => setImmediate(resolve));
    core.profiles.clear();
    hold.release();
    await loading;
    assert.equal(state.loaded, false);
    assert.equal(state.explicit.size, 0);
    assert.equal(state.definitions.length, 0);
    const profile = (await core.profiles.list())[0];
    assert.ok(profile);
    core.profiles.select(profile);
    fakeSettings.allowed = false;
    const next = new SettingsState(core.session, () => undefined);
    const count = fake.requests.length;
    await next.load();
    assert.ok(next.error);
    assert.deepEqual(fake.requests.slice(count).map(request => request.path), ["/settings/contract/capabilities"]);
    next.stop();
});

test("HDR stays a device boolean and Dolby Vision and Seek Cache are never read or written", async () => {
    const { state, fakeSettings, core, fake } = await setup(true, true);
    assert.equal(state.definitions.some(def => def.key === HDR_KEY && def.device && !def.profile), true);
    assert.equal(state.definitions.some(def => (def.key as string) === DOLBY_VISION_KEY), false);
    assert.equal(state.definitions.some(def => (def.key as string) === SEEK_CACHE_KEY), false);
    assert.equal(state.effective.get(HDR_KEY)?.value, true);
    assert.equal(state.scope(HDR_KEY), "profile_device");
    const profileReads = fake.requests.filter(request => {
        const scope = new URL(request.path, "https://fake.invalid").searchParams.get("scope");
        return request.path.startsWith("/settings/values?") && scope === "profile";
    });
    assert.equal(profileReads.some(request => request.path.includes(HDR_KEY)), false);
    const device = fakeSettings.device("p-owner", core.session.http.deviceId);
    await state.save(HDR_KEY, false);
    assert.equal(device.get(HDR_KEY), false);
    assert.equal(fakeSettings.profile().has(HDR_KEY), false);
    assert.equal([...device.keys()].join(" ").includes(DOLBY_VISION_KEY), false);
    assert.equal(state.effective.get(HDR_KEY)?.value, false);
    assert.equal(fake.requests.some(request => request.path.includes(DOLBY_VISION_KEY) || request.path.includes(SEEK_CACHE_KEY)), false);
    assert.equal(fake.requests.filter(request => request.method === "PUT").every(request => request.path.endsWith("?scope=profile_device")), true);
    state.stop();
});

function hdrDefinition(extra: Record<string, unknown> = {}) {
    const contract = structuredClone(fixture("settings_contract_ok"));
    const definition = {
        key: HDR_KEY, introduced_in: 1, persistence: "remote", allowed_scopes: ["profile_device"], resolution_order: ["profile_device", "default"],
        value_schema: { type: "boolean" }, default_value: true, platforms: ["ios", "tvos", "macos", "android", "android_tv"], recommended_control: "switch", ...extra,
    };
    return { ...contract, definitions: [...(contract.definitions as object[]), definition] };
}

test("the HDR definition is device-only and a mismatched contract hides it", () => {
    assert.equal(decodeSettingValue(HDR_KEY, true), true);
    const withDolby = hdrDefinition();
    (withDolby.definitions as object[]).push({ ...(withDolby.definitions as object[]).at(-1), key: DOLBY_VISION_KEY });
    assert.equal(decodeSettingsContract(withDolby).definitions.some(def => (def.key as string) === DOLBY_VISION_KEY), false);
    for (const value of [null, "true", 1]) assert.throws(() => decodeSettingValue(HDR_KEY, value), String(value));
    const accepted = decodeSettingsContract(hdrDefinition());
    assert.equal(accepted.definitions.some(def => def.key === HDR_KEY && def.device && !def.profile), true);
    const offered = decodeSettingsCapabilities({ api_version: 1, revision: "opaque", manifest_revision: 24, state: "available", allowed: true, scopes: ["profile", "profile_device"] });
    assert.equal(profileSettings(accepted, offered).some(def => def.key === HDR_KEY), true);
    const profileOnly = decodeSettingsCapabilities({ api_version: 1, revision: "opaque", manifest_revision: 24, state: "available", allowed: true, scopes: ["profile"] });
    assert.equal(profileSettings(accepted, profileOnly).some(def => def.key === HDR_KEY), false);
    for (const extra of [{ default_value: false }, { allowed_scopes: ["profile"] }, { value_schema: { type: "boolean", nullable: true } }, { recommended_control: "select" }]) {
        assert.equal(decodeSettingsContract(hdrDefinition(extra)).definitions.some(def => def.key === HDR_KEY), false, JSON.stringify(extra));
    }
    assert.throws(() => decodeSettingsContract({ ...hdrDefinition(), definitions: [...hdrDefinition().definitions as object[], hdrDefinition().definitions.at(-1)] }));
});

test("Home Options keys are profile settings, tizen absent from a platform list or not, and save at the profile scope", async () => {
    const home = await setup();
    assert.equal(home.state.definitions.some(def => def.key === NEXT_UP_MODE_KEY), false, "the vendored contract has none");
    home.fakeSettings.homeOptionRows = true;
    await home.state.load();
    assert.deepEqual(HOME_PREFERENCE_KEYS.map(key => home.state.definitions.some(def => def.key === key && def.profile)), [true, true, true]);
    assert.deepEqual(HOME_PREFERENCE_KEYS.map(key => home.state.effective.get(key)?.value), ["combined", false, false]);
    const before = home.fake.requests.length;
    await home.state.save(NEXT_UP_MODE_KEY, "separate");
    await home.state.save(HIDE_WATCHED_KEY, true);
    const writes = home.fake.requests.slice(before).filter(request => request.method === "PUT").map(request => [request.path, request.body]);
    assert.deepEqual(writes, [["/settings/values/ui.next_up_mode?scope=profile", { value: "separate" }], ["/settings/values/home.hide_watched_items?scope=profile", { value: true }]]);
    assert.equal(home.state.effective.get(NEXT_UP_MODE_KEY)?.value, "separate");
    assert.equal(home.fakeSettings.profile().get(HIDE_WATCHED_KEY), true);
    assert.equal(decodeSettingValue(NEXT_UP_MODE_KEY, "a_future_mode"), "a_future_mode", "an unknown mode never fails the batch");
    for (const [key, value] of [[NEXT_UP_MODE_KEY, ""], [NEXT_UP_MODE_KEY, true], [HIDE_WATCHED_KEY, "true"], [NEW_RELEASES_FIRST_KEY, null]] as const satisfies readonly (readonly [SettingsKey, unknown])[]) assert.throws(() => decodeSettingValue(key, value), `${key} ${String(value)}`);
    const mismatched = structuredClone(fixture("settings_contract_ok"));
    mismatched.definitions = [...(mismatched.definitions as object[]), { key: HIDE_WATCHED_KEY, introduced_in: 12, persistence: "remote", allowed_scopes: ["profile"], resolution_order: ["profile", "default"], value_schema: { type: "enum" }, default_value: false }];
    assert.equal(decodeSettingsContract(mismatched).definitions.some(def => def.key === HIDE_WATCHED_KEY), false, "a mismatched schema hides the row");
    home.state.stop();
});

test("settings expose typed discovery, explicit/effective reads, nullable writes and reset", () => {
    for (const operation of ["settingsCapabilities", "settingsContract", "settingsValues", "effectiveSettings", "putSetting", "deleteSetting"]) {
        assert.ok(operation in operations, `missing native operation: ${operation}`);
    }
});

test("decoders retain policy metadata, require all requested rows and use opaque capability revision", () => {
    const capability = decodeSettingsCapabilities({ api_version: 1, revision: "opaque", manifest_revision: 24, state: "available", allowed: true, scopes: ["profile"] });
    assert.equal(capability.revision, "opaque");
    assert.equal(capability.manifestRevision, 24);
    assert.throws(() => decodeSettingsCapabilities({ ...capability, api_version: 1, revision: 24 }));
    const contract = decodeSettingsContract(fixture("settings_contract_ok"));
    assert.equal(contract.definitions.find(def => def.key === AUDIO_KEY)?.options.find(option => option.value === "fr-CA")?.introducedIn, 8);
    const raw = { key: AUDIO_KEY, value: "en", source: "profile_device", definition_revision: 24, constrained: true, requested_value: "fr", stored_value: "fr", permitted_values: [null, "en"], suggested_values: ["en", "fr"] };
    const effective = decodeEffectiveSettings([AUDIO_KEY], { items: [raw], revision: 24 }).get(AUDIO_KEY);
    assert.deepEqual(effective?.permittedValues, [null, "en"]);
    assert.equal(effective?.requestedValue, "fr");
    assert.equal(effective?.storedValue, "fr");
    assert.equal(effective?.source, "profile_device");
    assert.throws(() => decodeEffectiveSettings(SETTINGS_KEYS, { items: [raw], revision: 24 }));
    assert.throws(() => decodeExplicitSettings([AUDIO_KEY], { items: [], revision: 24 }));
    assert.throws(() => decodeExplicitSettings([AUDIO_KEY], { items: [{ key: AUDIO_KEY, scope: "profile", is_set: true }], revision: 24 }));
});

// OverlayConfig.images at silo-server 3f1081bdfe82285ede3925473a1d63bb197e68f5 (OverlayImage: ref, name, url, width, height).
test("overlay-config lists its badge images, an older server none, and a malformed image fails the read", () => {
    const image = { ref: `${"a".repeat(64)}.webp`, name: "4K Dolby Vision", url: `/api/v2/overlay-images/${"a".repeat(64)}.webp`, width: 300, height: 120 };
    const base = { enabled: true, quick_actions_enabled: false, quick_actions_default: "both" };
    assert.deepEqual(decodeOverlayConfig({ ...base, images: [image], image_uploads_available: true }).images, [{ ref: image.ref, url: image.url, width: 300, height: 120 }]);
    assert.deepEqual(decodeOverlayConfig(base).images, []);
    assert.throws(() => decodeOverlayConfig({ ...base, images: {} }), WireError);
    assert.throws(() => decodeOverlayConfig({ ...base, images: [{ ...image, width: "300" }] }), WireError);
});

test("the TV time zone setting is a non-blank name", () => {
    const zone = "Australia/Melbourne";
    assert.equal(decodeSettingValue(TV_TIMEZONE_KEY, zone), zone);
    for (const value of [null, undefined, "", " ", 0, true]) assert.throws(() => decodeSettingValue(TV_TIMEZONE_KEY, value), WireError, String(value));
});

const subtitlePairPath = "/profiles/p-owner";
const pairRead = "/settings/values?scope=profile&keys=playback.subtitle_language&keys=playback.subtitle_mode";
const effectivePairRead = "/settings/values/effective?keys=playback.subtitle_language&keys=playback.subtitle_mode";
const pairWrite = ["PATCH", subtitlePairPath, { subtitle_language: "fr", subtitle_mode: "always" }, "p-owner"];

async function setupSubtitlePair() {
    const h = await setup();
    h.fakeSettings.profileSubtitles = true;
    await h.state.load();
    const start = h.fake.requests.length;
    const requests = () => h.fake.requests.slice(start).map(r => [r.method, r.path, r.body, r.headers["x-profile-id"]]);
    const values = () => [h.state.subtitleProfileValue("playback.subtitle_language"), h.state.subtitleProfileValue("playback.subtitle_mode")];
    return { ...h, requests, values };
}

test("a lost Always on answer is confirmed only by both Profile values, even under an override", async () => {
    const { state, fake, fakeSettings, requests, values } = await setupSubtitlePair();
    fakeSettings.overrides.set("playback.subtitle_language", "en");
    fake.dropNextAnswer(subtitlePairPath);
    await state.setAlwaysOn("fr");
    assert.deepEqual(requests(), [pairWrite, ["GET", pairRead, undefined, "p-owner"], ["GET", effectivePairRead, undefined, "p-owner"]]);
    assert.equal(state.error, undefined);
    assert.equal(state.canRetry, false);
    assert.deepEqual(values(), ["fr", "always"]);
    assert.equal(state.effective.get("playback.subtitle_language")?.value, "en");
    state.stop();
});

for (const [language, mode] of [["fr", "auto"], ["en", "always"]] as const) test(`a lost Always on answer stays retryable after reading ${language} and ${mode}`, async () => {
    const { state, fake, requests, values } = await setupSubtitlePair();
    fake.dropNextAnswer(subtitlePairPath);
    fake.script(pairRead, { status: 200, body: { revision: 24, items: [
        { key: "playback.subtitle_language", scope: "profile", profile_id: "p-owner", is_set: true, revision: 1, value: language },
        { key: "playback.subtitle_mode", scope: "profile", profile_id: "p-owner", is_set: true, revision: 1, value: mode },
    ] } });
    await state.setAlwaysOn("fr");
    assert.deepEqual(values(), [language, mode]);
    assert.ok(state.error);
    assert.equal(state.canRetry, true);
    assert.deepEqual(requests().filter(r => r[0] !== "GET"), [pairWrite]);
    await state.retry();
    assert.deepEqual(requests().filter(r => r[0] !== "GET"), [pairWrite, pairWrite]);
    assert.deepEqual(values(), ["fr", "always"]);
    assert.equal(state.canRetry, false);
    assert.equal(state.error, undefined);
    state.stop();
});

test("retry checks an unconfirmed pair before writing again and rejects another Profile's answer", async () => {
    const { state, fake, requests, values } = await setupSubtitlePair();
    fake.dropNextAnswer(subtitlePairPath);
    fake.script(pairRead, { status: 200, body: { revision: 24, items: [
        { key: "playback.subtitle_language", scope: "profile", profile_id: "p-kid", is_set: true, revision: 1, value: "fr" },
        { key: "playback.subtitle_mode", scope: "profile", profile_id: "p-kid", is_set: true, revision: 1, value: "always" },
    ] } });
    await state.setAlwaysOn("fr");
    assert.deepEqual(values(), [null, "auto"]);
    assert.ok(state.error);
    assert.equal(state.canRetry, true);
    await state.retry();
    assert.deepEqual(requests().map(r => r[1]), [subtitlePairPath, pairRead, effectivePairRead, pairRead, effectivePairRead]);
    assert.deepEqual(values(), ["fr", "always"]);
    assert.equal(state.canRetry, false);
    assert.equal(state.error, undefined);
    state.stop();
});

test("a refused Always on save cannot be confirmed by overrides, and retry sends both fields", async () => {
    const { state, fake, fakeSettings, requests, values } = await setupSubtitlePair();
    fakeSettings.overrides.set("playback.subtitle_language", "fr").set("playback.subtitle_mode", "always");
    fake.script(subtitlePairPath, problem(422, "validation_failed", "Refused"));
    await state.setAlwaysOn("fr");
    assert.deepEqual(values(), [null, "auto"]);
    assert.equal(state.canRetry, true);
    await state.retry();
    assert.deepEqual(requests().filter(r => r[0] !== "GET"), [pairWrite, pairWrite]);
    assert.deepEqual(values(), ["fr", "always"]);
    assert.equal(state.error, undefined);
    state.stop();
});

for (const leave of ["switch Profile", "leave Settings"]) test(`late Always on answer after ${leave} cannot refresh or retry`, async () => {
    const { state, fake, core, requests } = await setupSubtitlePair();
    const hold = fake.hold(subtitlePairPath, true);
    const saving = state.setAlwaysOn("fr");
    while (!fake.heldReplies) await new Promise<void>(resolve => setImmediate(resolve));
    await state.setAlwaysOn("en");
    if (leave === "switch Profile") core.profiles.select((await core.profiles.list())[1]!);
    else state.stop();
    hold.release();
    await saving;
    assert.deepEqual(requests().filter(r => r[1] !== "/profiles"), [pairWrite]);
    assert.equal(state.loaded, false);
    assert.equal(state.explicit.size, 0);
    assert.equal(state.canRetry, false);
});

test("an empty subtitle language reads as null in all effective fields but remains invalid for writes", () => {
    const key = "playback.subtitle_language";
    const row = { key, source: "profile", definition_revision: 24, value: "", requested_value: "", stored_value: "" };
    const effective = decodeEffectiveSettings([key], { revision: 24, items: [row] }).get(key);
    assert.equal(effective?.value, null);
    assert.equal(effective?.requestedValue, null);
    assert.equal(effective?.storedValue, null);
    assert.throws(() => decodeSettingValue(key, ""));
});

test("an empty stored language and an unavailable language read leave Behavior usable", async () => {
    const { state, fake, fakeSettings } = await setup();
    fakeSettings.profileSubtitles = true;
    fakeSettings.supportsBatchedEffective = false;
    fakeSettings.profile().set("playback.subtitle_language", "");
    fake.script("/settings/values/effective?keys=playback.subtitle_language", problem(422, "validation_failed", "Unavailable"));
    await state.load();
    assert.equal(state.loaded, true);
    assert.equal(state.effective.has("playback.subtitle_language"), false);
    assert.equal(state.subtitleProfileValue("playback.subtitle_language"), null);
    await state.save("playback.subtitle_mode", "off");
    assert.equal(state.subtitleProfileValue("playback.subtitle_mode"), "off");
    assert.deepEqual(fake.requests.filter(r => r.method === "PUT").map(r => [r.path, r.body]), [["/settings/values/playback.subtitle_mode?scope=profile", { value: "off" }]]);
    state.stop();
});

const fallbackKey = "playback.subtitle_fallback_language";

test("the fallback setting accepts nullable language tags and checks Profile identity", () => {
    for (const value of [null, "fr", "pt-BR", "yue-Hant-HK"]) assert.equal(decodeSettingValue(fallbackKey, value), value);
    for (const bad of ["", "en_US", "original", "de-1901-1901", false]) {
        assert.throws(() => decodeSettingValue(fallbackKey, bad), /subtitle_fallback_language\.value/);
    }
    const wrongProfile = { key: fallbackKey, scope: "profile", profile_id: "p-kid", is_set: true, revision: 1, value: "it" };
    assert.throws(() => decodeExplicitSettings([fallbackKey], { revision: 40, items: [wrongProfile] }, "profile", { profileId: "p-owner", deviceId: "tv" }), /profile_id/);
});

test("a fallback definition from another revision or kept on the device is not offered", () => {
    const fallback = { key: fallbackKey, introduced_in: 40, persistence: "remote", allowed_scopes: ["profile"], resolution_order: ["profile", "default"],
        value_schema: { type: "language_tag", nullable: true }, default_value: null, recommended_control: "select", suggested_options: "playback_subtitle_languages", unset_label: "None" };
    for (const change of [{}, { introduced_in: 39 }, { persistence: "local" }]) {
        const contract = fixture("settings_contract_ok");
        assert.ok(Array.isArray(contract.definitions));
        contract.definitions = [...contract.definitions.filter(def => (def as { key?: string }).key !== fallbackKey), { ...fallback, ...change }];
        contract.option_sets = { ...contract.option_sets as object, playback_subtitle_languages: { type: "language_tag", options: [{ value: "fr", introduced_in: 1 }] } };
        assert.equal(decodeSettingsContract(contract).definitions.some(def => def.key === fallbackKey), Object.keys(change).length === 0, JSON.stringify(change));
    }
});

test("only a revision 40 offer adds fallback to the existing Profile and effective reads", async () => {
    const { state, fakeSettings, fake } = await setup();
    fakeSettings.profileSubtitles = true;
    fakeSettings.revision = 39;
    await state.load();
    assert.equal(fake.requests.some(r => r.path.includes(fallbackKey)), false);
    fakeSettings.revision = 40;
    fakeSettings.profile().set("playback.subtitle_language", "en");
    const start = fake.requests.length;
    await state.load();
    assert.deepEqual(fake.requests.slice(start).filter(r => r.path.includes(fallbackKey)).map(r => r.path.split("&keys=")[0]), [
        "/settings/values?scope=profile", "/settings/values/effective?keys=ui.disabled_library_ids",
    ]);
    assert.deepEqual(state.definitions.find(def => def.key === fallbackKey)?.options.map(option => option.value), ["en", "fr"]);
    assert.equal(state.subtitleProfileValue(fallbackKey), null);
    await state.save(fallbackKey, "fr");
    await state.load();
    assert.equal(state.subtitleProfileValue(fallbackKey), "fr");
    await state.save(fallbackKey, null);
    assert.equal(state.subtitleProfileValue(fallbackKey), null);
    assert.deepEqual(fake.requests.filter(r => r.method === "PUT").map(r => [r.path, r.body]), ["fr", null].map(value => [`/settings/values/${fallbackKey}?scope=profile`, { value }]));
});

test("a failed subtitle read retains the confirmed fallback until Retry or a Profile change", async () => {
    const { state, fakeSettings, fake, core } = await setup();
    fakeSettings.profileSubtitles = true;
    fakeSettings.revision = 40;
    fakeSettings.supportsBatchedEffective = false;
    fakeSettings.profile().set("playback.subtitle_language", "en").set(fallbackKey, "fr");
    await state.load();
    assert.equal(state.subtitleProfileValue(fallbackKey), "fr");
    fake.script(`/settings/values/effective?keys=${fallbackKey}`, problem(422, "validation_failed", "Unavailable"));
    fakeSettings.profile().set(fallbackKey, "es");
    await state.load();
    assert.ok(state.error);
    assert.equal(state.loaded, false);
    assert.equal(state.subtitleProfileValue(fallbackKey), "fr");
    await state.save(fallbackKey, null);
    assert.equal(fake.requests.filter(r => r.method === "PUT").length, 0);
    await state.retry();
    assert.equal(state.error, undefined);
    assert.equal(state.subtitleProfileValue(fallbackKey), "es");
    const hold = fake.hold("/settings/contract", true);
    const pending = state.load();
    await settle();
    assert.equal(state.subtitleProfileValue(fallbackKey), "es");
    core.profiles.select((await core.profiles.list())[1]!);
    hold.release();
    await pending;
    assert.equal(state.explicit.has(fallbackKey), false);
    assert.equal(state.effective.has(fallbackKey), false);
    assert.equal(state.loaded, false);
});

test("fallback Retry checks an uncertain Profile save before repeating a write", async () => {
    const { state, fakeSettings, fake } = await setup();
    fakeSettings.profileSubtitles = true;
    fakeSettings.revision = 40;
    fakeSettings.profile().set("playback.subtitle_language", "en").set(fallbackKey, "fr");
    await state.load();
    const path = `/settings/values/${fallbackKey}?scope=profile`;
    const hold = fake.hold(path, true);
    const saving = state.save(fallbackKey, null);
    await settle();
    fake.script(`/settings/values?scope=profile&keys=${fallbackKey}`, problem(500, "internal_error", "Unavailable"));
    hold.release();
    await saving;
    assert.equal(state.canRetry, true);
    assert.equal(state.subtitleProfileValue(fallbackKey), "fr");
    await state.retry();
    assert.equal(state.subtitleProfileValue(fallbackKey), null);
    assert.deepEqual(fake.requests.filter(r => r.method === "PUT").map(r => [r.path, r.body]), [[path, { value: null }]]);
});

test("a disabled fallback is never cleared when the Profile has no language or turns subtitles off", async () => {
    const { state, fakeSettings, fake } = await setup();
    fakeSettings.profileSubtitles = true;
    fakeSettings.revision = 40;
    const profile = fakeSettings.profile().set(fallbackKey, "fr");
    for (const [language, mode] of [[null, "auto"], ["en", "off"], ["und", "always"]] as const) {
        profile.set("playback.subtitle_language", language).set("playback.subtitle_mode", mode);
        await state.load();
        await state.save(fallbackKey, null);
        assert.equal(state.subtitleProfileValue(fallbackKey), "fr");
        assert.equal(profile.get(fallbackKey), "fr");
    }
    assert.equal(fake.requests.filter(r => r.method === "PUT").length, 0);
});
