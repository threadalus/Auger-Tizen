import assert from "node:assert/strict";
import { test } from "node:test";
import { LivePlayer } from "../../src/player/liveTV.ts";
import { decodeLiveCapabilities } from "../../src/contracts/v2/liveTV.ts";
import { HDR_KEY } from "../../src/contracts/v2/settings.ts";
import type { StartupSettingsCache } from "../../src/player/startupSettings.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { FakeSilo, fixture, problem, type Reply } from "./support/fakeSilo.ts";
import { connected, signIn } from "./support/harness.ts";

const start = "/tv/channels/ch-000/session";
const read = "/tv/sessions/session-7";
const session: Record<string, unknown> = { ...fixture("tv_live_session_ready"), channel_id: "ch-000", heartbeat_interval_seconds: 3 };
const playback = session.playback as Record<string, unknown>;
const hevc = { ...session, playback: { ...playback, video: { ...playback.video as object, codec: "hevc", width: 3840, height: 2160 } } };
const delivery = String(session.master_url).slice("/api/v2".length);
const UHD_SDR = { video_codecs: ["hevc"], dynamic_ranges: [], max_width: 3840, max_height: 2160 };
const UHD_HDR = { ...UHD_SDR, dynamic_ranges: ["hdr10"] };

interface Setup {
    readonly tizenVersion?: string | undefined;
    readonly uhd?: boolean | undefined;
    readonly hdr?: boolean | undefined;
    readonly hdrSetting?: boolean;
    readonly capability?: Reply;
    readonly granted?: Record<string, unknown>;
    /** The HDR setting of a startup read that is still fresh. */
    readonly cachedHdr?: boolean;
}

const offered = (live_hevc?: unknown): Reply => {
    const { live_hevc: _, ...rest } = fixture("tv_capabilities_available");
    return { status: 200, body: { ...rest, supported_modes: ["live"], ...(live_hevc === undefined ? {} : { live_hevc }) } };
};

const invalid = (location: string): Reply => {
    const reply = problem(422, "validation_failed", "");
    return { ...reply, body: { ...reply.body as object, errors: [{ location, code: "unknown_field" }] } };
};

async function rig(setup: Setup = {}) {
    const { uhd, hdr, hdrSetting = true, capability = offered(true), granted = hevc } = setup;
    const clock = new ManualClock();
    const fake = new FakeSilo(clock);
    const h = await connected({ clock, fake });
    await signIn(h);
    const owner = (await h.core.profiles.list())[0]!;
    h.core.profiles.select(owner);
    const settings = new FakeSettings(fake);
    settings.hdrRows = true;
    settings.overrides.set(HDR_KEY, hdrSetting);
    fake.extraRoutes.push((method, path) => {
        if (path === "/tv/capabilities") return capability;
        if (path === "/playback/capabilities") return { status: 200, body: fixture("playback_capability_available") };
        if (path === start) return { status: 201, body: granted };
        if (path === read && method === "DELETE") return { status: 204 };
        if (path === read || path === read + "/heartbeat") return { status: 200, body: granted };
        return undefined;
    });
    fake.script(delivery, ...Array.from({ length: 6 }, () => ({ status: 200, text: "#EXTM3U\n#EXTINF:2,\nseg.m4s" })));
    const avplay = new FakeAVPlay();
    let seed = 0;
    const probeScope = { webapis: { productinfo: { isUdPanelSupported: () => uhd }, avinfo: { isHdrTvSupport: () => hdr } } };
    const player = new LivePlayer(h.core.session, {
        avplay, clock, randomBytes: bytes => bytes.fill(++seed), probeScope,
        ...("tizenVersion" in setup ? { tizenVersion: setup.tizenVersion } : { tizenVersion: "Tizen 9.0" }),
    }, () => {}, setup.cachedHdr === undefined ? undefined
        : { fresh: () => ({ hdrEnabled: setup.cachedHdr }) } as unknown as StartupSettingsCache);
    const requests = (path: string, method?: string) => fake.requests.filter(r => r.path === path && (!method || r.method === method));
    const declared = () => requests(start).map(r => r.body?.client_capabilities);
    const attempts = () => requests(start).map(r => r.body?.attempt_id);
    const open = async () => { player.start("ch-000"); await settle(); };
    const moving = () => { avplay.finishPrepare(); avplay.tick(0); avplay.tick(500); };
    return { ...h, avplay, player, requests, declared, attempts, open, moving };
}

for (const [name, setup, body] of [
    ["a 4K HDR panel", { uhd: true, hdr: true }, UHD_HDR],
    ["Tizen 8.0", { tizenVersion: "Tizen 8.0", uhd: true, hdr: true }, UHD_HDR],
    ["Tizen 10.0", { tizenVersion: "Tizen 10.0", uhd: true, hdr: true }, UHD_HDR],
    ["a 4K HDR panel with the HDR setting off", { uhd: true, hdr: true, hdrSetting: false }, UHD_SDR],
    ["a 4K SDR panel", { uhd: true, hdr: false }, UHD_SDR],
    ["a panel without an HDR answer", { uhd: true }, UHD_SDR],
    ["a Full HD panel", { uhd: false, hdr: true }, { ...UHD_HDR, max_width: 1920, max_height: 1080 }],
    ["a panel without a 4K answer", { hdr: true }, { ...UHD_HDR, max_width: 1920, max_height: 1080 }],
] as const) test(`${name} declares what it decodes`, async () => {
    const { player, declared, open } = await rig(setup);
    await open();
    assert.deepEqual(declared(), [body]);
    player.stop();
});

for (const [name, setup] of [
    ["a Server that does not offer live HEVC", { capability: offered(false) }],
    ["an older Server", { capability: offered() }],
    ["an unusable live_hevc", { capability: offered("yes") }],
    ["a refused capability read", { capability: problem(403, "permission_denied", "") }],
    ["a malformed capability", { capability: { status: 200, body: {} } }],
] as const) test(`${name} gets today's empty declaration`, async () => {
    const { player, declared, open } = await rig({ uhd: true, hdr: true, ...setup });
    await open();
    assert.deepEqual(declared(), [{}]);
    player.stop();
});

for (const tizenVersion of ["Tizen 7.0", "Tizen 4.0", undefined]) test(`${tizenVersion ?? "an unknown Tizen version"} sends an empty declaration without another read`, async () => {
    const { player, declared, requests, open } = await rig({ tizenVersion, uhd: true, hdr: true });
    await open();
    assert.deepEqual(declared(), [{}]);
    assert.equal(requests("/tv/capabilities").length, 0);
    assert.equal(requests("/settings/contract/capabilities").length, 0);
    player.stop();
});

test("an unreadable HDR setting declares SDR only", async () => {
    const { player, clock, fake, declared, open } = await rig({ uhd: true, hdr: true });
    fake.script("/settings/contract/capabilities", problem(500, "internal", ""), problem(500, "internal", ""), problem(500, "internal", ""));
    await open();
    await clock.advance(10000);
    assert.deepEqual(declared(), [UHD_SDR]);
    player.stop();
});

for (const [name, fail] of [
    ["AVPlay cannot prepare it", (av: FakeAVPlay) => av.finishPrepare("PLAYER_ERROR_NOT_SUPPORTED_FORMAT")],
    ["AVPlay fails before a picture", (av: FakeAVPlay) => { av.finishPrepare(); av.tick(0); av.listener!.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT"); }],
] as const) test(`when ${name}, the session is released and the channel starts once without HEVC`, async () => {
    const { player, fake, avplay, requests, declared, attempts, open, moving } = await rig({ uhd: true, hdr: true });
    await open();
    const release = fake.hold(read);
    fail(avplay);
    await settle();
    assert.equal(requests(read, "DELETE").length, 1);
    assert.equal(declared().length, 1, "the old session still holds the stream");
    fake.script(start, { status: 201, body: session });
    release.release();
    await settle();
    assert.deepEqual(declared(), [UHD_HDR, {}]);
    assert.notEqual(attempts()[0], attempts()[1]);
    assert.equal(avplay.urls.length, 2);
    moving();
    assert.equal(player.state.phase, "playing");
    assert.equal(player.stats.format?.video, "h264");
    player.stop();
});

test("a clock that never leaves zero is no picture, so the channel starts without HEVC after the picture timeout", async () => {
    const { player, clock, avplay, declared, open } = await rig({ uhd: true });
    await open();
    avplay.finishPrepare();
    avplay.tick(0);
    await clock.advance(19999);
    assert.equal(declared().length, 1);
    await clock.advance(1);
    assert.deepEqual(declared(), [UHD_SDR, {}]);
    player.stop();
});

test("buffering that ends without a picture keeps the picture timeout", async () => {
    const { player, clock, avplay, declared, open } = await rig({ uhd: true });
    await open();
    avplay.finishPrepare();
    avplay.tick(0);
    avplay.listener!.onbufferingstart();
    await clock.advance(1000);
    avplay.listener!.onbufferingcomplete();
    avplay.tick(0);
    await clock.advance(18999);
    assert.equal(declared().length, 1);
    await clock.advance(1);
    assert.deepEqual(declared(), [UHD_SDR, {}]);
    player.stop();
});

test("a failed fallback shows the usual error and reconnecting never declares HEVC again", async () => {
    const failed = await rig({ uhd: true });
    await failed.open();
    failed.avplay.finishPrepare("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle();
    failed.avplay.finishPrepare("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await failed.clock.advance(60000);
    assert.deepEqual(failed.player.state, { phase: "refused", message: "player.error.couldNotStart" });
    assert.deepEqual(failed.declared(), [UHD_SDR, {}]);

    const { player, fake, clock, avplay, declared, open, moving } = await rig({ uhd: true });
    await open();
    avplay.finishPrepare("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle();
    moving();
    fake.script(read + "/heartbeat", { status: 200, body: { ...session, state: "ended", master_url: "", end_reason: "upstream_lost" } });
    await clock.advance(3000);
    assert.deepEqual(declared(), [UHD_SDR, {}, {}]);
    player.stop();
});

test("a stream that has shown a picture reopens the same session and keeps HEVC", async () => {
    const { player, clock, avplay, requests, declared, open, moving } = await rig({ uhd: true });
    await open();
    moving();
    avplay.listener!.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await clock.advance(1000);
    assert.equal(avplay.urls.length, 2);
    avplay.finishPrepare("PLAYER_ERROR_CONNECTION_FAILED");
    await settle();
    assert.deepEqual(declared(), [UHD_SDR]);
    assert.equal(requests(read, "DELETE").length, 1);
    assert.equal(player.state.phase, "refused");
});

test("a channel that arrived as H.264 anyway is not started again when it fails", async () => {
    const slow = await rig({ uhd: true, granted: session });
    await slow.open();
    slow.avplay.finishPrepare();
    slow.avplay.tick(0);
    slow.avplay.tick(500);
    await slow.clock.advance(60000);
    assert.equal(slow.avplay.urls.length, 1, "its picture timeout is unchanged");
    slow.player.stop();

    const { player, avplay, declared, open } = await rig({ uhd: true, granted: session });
    await open();
    avplay.finishPrepare("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle();
    assert.deepEqual(declared(), [UHD_SDR]);
    assert.deepEqual(player.state, { phase: "refused", message: "player.error.couldNotStart" });
});

test("a Server that does not know the declaration is asked once more without it", async () => {
    const { player, fake, declared, attempts, open } = await rig({ uhd: true });
    const refused = invalid("body.client_capabilities.dynamic_ranges");
    fake.script(start, refused, refused);
    await open();
    assert.deepEqual(declared(), [UHD_SDR, {}]);
    assert.notEqual(attempts()[0], attempts()[1]);
    assert.deepEqual(player.state, { phase: "refused", message: "error.validation_failed" });
});

for (const [status, id, code] of [
    [409, "tv_stream_limit_reached", "account"], [409, "tv_stream_limit_reached", "conversion_off"], [403, "permission_denied", undefined],
    [404, "not_found", undefined], [422, "tv_unsupported_source", undefined],
] as const) test(`a ${code ?? id} refusal starts nothing else`, async () => {
    const { player, clock, fake, declared, open } = await rig({ uhd: true });
    const refused = problem(status, id, "");
    fake.script(start, { ...refused, body: { ...refused.body as object, ...(code && { errors: [{ code }] }) } });
    await open();
    await clock.advance(60000);
    assert.deepEqual(declared(), [UHD_SDR]);
    assert.equal(player.state.phase, "refused");
});

test("a refusal of another field starts nothing else", async () => {
    const { player, fake, declared, open } = await rig({ uhd: true });
    fake.script(start, invalid("body.attempt_id"));
    await open();
    assert.deepEqual(declared(), [UHD_SDR]);
    assert.equal(player.state.phase, "refused");
});

test("the HDR setting is read only when the Server and the panel need it", async () => {
    for (const [setup, reads] of [[{ hdr: true, capability: offered(false) }, 0], [{ hdr: false }, 0], [{ hdr: true }, 1]] as const) {
        const { player, requests, open } = await rig(setup);
        await open();
        assert.equal(requests("/settings/contract/capabilities").length, reads);
        assert.equal(requests(start).length, 1);
        player.stop();
    }
});

test("a fresh startup read answers for the HDR setting without another request", async () => {
    const { player, declared, requests, open } = await rig({ uhd: true, hdr: true, hdrSetting: true, cachedHdr: false });
    await open();
    assert.deepEqual(declared(), [UHD_SDR]);
    assert.equal(requests("/settings/contract/capabilities").length, 0);
    player.stop();
});

test("a lost answer repeats the same attempt and declaration", async () => {
    const { player, clock, fake, declared, attempts, open } = await rig({ uhd: true });
    fake.dropNextAnswer(start);
    await open();
    await clock.advance(1000);
    assert.deepEqual(declared(), [UHD_SDR, UHD_SDR]);
    assert.equal(attempts()[0], attempts()[1]);
    player.stop();
});

for (const exit of ["leaving", "a Profile switch", "sign-out"] as const) test(`${exit} during the fallback starts nothing`, async () => {
    const { player, core, clock, fake, avplay, declared, open } = await rig({ uhd: true });
    await open();
    const release = fake.hold(read);
    avplay.finishPrepare("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle();
    if (exit === "leaving") player.stop();
    else if (exit === "sign-out") await core.session.logout();
    else core.profiles.clear();
    release.release();
    await clock.advance(60000);
    assert.equal(declared().length, 1);
    assert.equal(avplay.state, "NONE");
});

test("an HEVC TV reuses the Live tab probe for both the start and heartbeat", async () => {
    const { player, declared, requests, clock, moving } = await rig({ uhd: true, hdr: false });
    const details = decodeLiveCapabilities({ ...fixture("tv_capabilities_available"), supported_modes: ["live"], live_hevc: true, live_stall_reports: true });
    player.start("ch-000", undefined, () => details);
    await settle();
    moving();
    await clock.advance(3000);
    assert.deepEqual(declared(), [UHD_SDR]);
    assert.equal(requests("/tv/capabilities").length, 0);
    assert.deepEqual(requests(read + "/heartbeat").map(r => r.body), [{ is_paused: false, stall_count: 0, stalled_ms: 0 }]);
    player.stop();
});
