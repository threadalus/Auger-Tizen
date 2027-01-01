import assert from "node:assert/strict";
import { test } from "node:test";
import { liveTV } from "../../src/api/liveTVOperations.ts";
import { supportsLive } from "../../src/contracts/v2/liveTV.ts";
import { decodeProblem, WireError } from "../../src/contracts/v2/wire.ts";
import { DiagnosticsCollector, redactDiagnosticText } from "../../src/diagnostics.ts";
import { fixture } from "./support/fakeSilo.ts";

test("TV requires an allowed Profile and live support, and selects only listed playable live channels", () => {
    const capability = liveTV.capabilityDetails();
    assert.equal(capability.path, "/tv/capabilities");
    const available = fixture("tv_capabilities_available");
    assert.equal(supportsLive(capability.decode(available)), false, "this fixture supports scheduled channels only");
    assert.equal(supportsLive(capability.decode({ ...available, supported_modes: ["live"] })), true);
    assert.equal(supportsLive(capability.decode({ ...fixture("tv_capabilities_disabled"), supported_modes: ["live"] })), false);
    assert.equal(supportsLive(capability.decode({ ...available, supported_modes: ["live"], allowed: false })), false);
    const list = liveTV.channels();
    assert.equal(list.path, "/tv/channels?mode=live");
    const page = list.decode(fixture("tv_channels_live_only"));
    assert.equal(page.channelId, "ch-000");
    assert.ok(page.nextCursor);
    assert.equal(liveTV.channels("x/y+").path, "/tv/channels?mode=live&cursor=x%2Fy%2B");
    assert.equal(list.decode(fixture("tv_channels_none_allowed")).channelId, undefined);
    const live = { id: "yes", mode: "live", listed: true };
    assert.equal(list.decode({ items: [{ ...live, id: "a", mode: "scheduled" }, { ...live, id: "b", unplayable: "new" },
        { ...live, id: "c", listed: false }, live] }).channelId, "yes");
});

test("session requests use opaque IDs, one attempt, the installation and baseline live capabilities", () => {
    const start = liveTV.start("a/b", "install", "player", "attempt");
    assert.equal(start.method, "POST");
    assert.equal(start.path, "/tv/channels/a%2Fb/session");
    assert.deepEqual(start.body, { installation_id: "install", player_instance_id: "player", attempt_id: "attempt", client_capabilities: {} });
    const hevc = { video_codecs: ["hevc"], dynamic_ranges: ["hdr10"], max_width: 3840, max_height: 2160 } as const;
    assert.deepEqual(liveTV.start("a", "install", "player", "attempt", hevc).body, { ...start.body as object, client_capabilities: hevc });
    assert.equal(start.decode(fixture("tv_live_session_started")).state, "ready");
    const get = liveTV.read("s/1");
    assert.equal(get.path, "/tv/sessions/s%2F1");
    const ready = get.decode(fixture("tv_live_session_ready"));
    assert.equal(ready.heartbeatSeconds, 15);
    assert.deepEqual(ready.format, { video: "h264", width: 1920, height: 1080, audio: "aac" });
    const beat = liveTV.heartbeat("s/1", true);
    assert.equal(beat.path, "/tv/sessions/s%2F1/heartbeat");
    assert.equal(beat.method, "POST");
    assert.deepEqual(beat.body, { is_paused: true });
    assert.equal(beat.decode(fixture("tv_live_session_replaced")).endReason, "replaced");
    const stop = liveTV.stop("s/1");
    assert.equal(stop.method, "DELETE");
    assert.equal(stop.path, get.path);
    assert.equal(stop.decode(undefined), undefined);
    for (const [name, code] of [["channel_not_found", 404], ["heartbeat_unknown", 404], ["not_available", 501]] as const) {
        assert.equal(decodeProblem(fixture("tv_live_session_" + name)).status, code);
    }
    for (const heartbeat_interval_seconds of [0, -1, 1.5, "2"]) {
        assert.throws(() => get.decode({ ...fixture("tv_live_session_ready"), heartbeat_interval_seconds }), WireError);
    }
});

test("only a Server-relative live grant may open, and no grant survives serialization or diagnostics", () => {
    const decode = liveTV.read("id").decode;
    const raw = fixture("tv_live_session_ready");
    const base = "https://server.invalid/silo";
    const grant = "private-sample";
    const path = "/api/v2/tv/live/s/" + grant + "/master.m3u8";
    const ready = decode({ ...raw, master_url: path });
    assert.ok(ready.playlist(base) === base + path);
    assert.ok(!JSON.stringify(ready).includes(grant));
    for (const master_url of [base + path, "//elsewhere.invalid" + path, path + "?query", path.replace(grant, ".."), path.replace(grant, "%2e%2e")]) {
        assert.equal(decode({ ...raw, master_url }).playlist(base) === undefined, true);
    }
    const diagnostics = new DiagnosticsCollector({ appVersion: "0", tvModel: "TV" });
    for (const address of [path, base + path, path.replace("master.m3u8", "v/0/segment.ts")]) {
        diagnostics.recordEvent("playback", "Failed " + address);
        assert.ok(!redactDiagnosticText(address).includes(grant));
    }
    assert.ok(!JSON.stringify(diagnostics.snapshot()).includes(grant));
    assert.ok(!JSON.stringify(diagnostics.reportFor("playback")).includes(grant));
});

test("decodes the scheduled and live lineup, On Now cards, and tune outcomes", () => {
    const capabilities = liveTV.capabilityDetails().decode({ ...fixture("tv_capabilities_available"), supported_modes: ["scheduled", "live"] });
    assert.deepEqual(capabilities.supportedModes, ["scheduled", "live"]);
    assert.equal(capabilities.timeshiftWindowSeconds, 1800);

    const channels = liveTV.channelList().decode(fixture("tv_channels_list"));
    assert.equal(channels.items.length, 2);
    assert.equal(channels.items[0]?.mode, "scheduled");
    assert.equal(channels.items[0]?.favorite, true);
    assert.equal(channels.total, 2);
    assert.equal(liveTV.channelList("live", "a/b").path, "/tv/channels?mode=live&cursor=a%2Fb");

    const onNow = liveTV.onNow().decode(fixture("tv_on_now"));
    assert.equal(onNow.items.length, 3);
    assert.equal(onNow.items[0]?.now?.program.title, "The Glass Horizon");
    assert.equal(onNow.items[0]?.next?.program.subtitle, "Landfall");
    assert.equal(onNow.items[1]?.reason, "no_program");
    assert.equal(onNow.serverTime, Date.parse("2026-01-02T18:04:05.000Z"));

    const tune = liveTV.tune("ch-000");
    assert.equal(liveTV.tune("ch/000").path, "/tv/channels/ch%2F000/tune");
    const onAir = tune.decode(fixture("tv_tune_on_air"));
    assert.equal(onAir.status, "on_air");
    if (onAir.status === "on_air") {
        assert.equal(onAir.fileId, "4217");
        assert.equal(onAir.startPositionSeconds, 2045);
        assert.equal(onAir.program.episodeNumber, 5);
    }
    const unavailable = tune.decode(fixture("tv_tune_unavailable"));
    assert.deepEqual(unavailable, {
        status: "unavailable", mode: "scheduled", serverTime: Date.parse("2026-01-02T18:04:05.000Z"),
        lineupRevision: "3f6c1d0a9b8e4c57a1d2e3f405162738", reason: "no_program", retryAfterSeconds: 300,
    });
});

test("Live tuning accepts only a matching channel, mode and valid scheduled file, never a delivery grant", () => {
    const slot = fixture("tv_tune_on_air");
    const tune = liveTV.tune("ch-000");
    assert.equal(tune.method, "POST");
    assert.equal(tune.body, undefined);
    const session = { ...slot, mode: "live", status: "session_required", master_url: "private" };
    assert.equal(tune.decode(session).status, "session_required");
    assert.ok(!JSON.stringify(tune.decode(session)).includes("private"));
    assert.equal(tune.decode({ ...session, program: undefined }).status, "session_required");
    assert.throws(() => liveTV.tune("another").decode(session), WireError);
    for (const file_id of ["0", "wrong", "-2"]) assert.throws(() => tune.decode({ ...slot, file_id }), WireError);
    assert.throws(() => tune.decode({ ...session, mode: "scheduled" }), WireError);
    assert.equal(liveTV.onNow("a/b").path, "/tv/on-now?limit=100&cursor=a%2Fb");
    assert.equal(liveTV.onNow().decode(fixture("tv_on_now_channel")).items[0]?.upcoming?.length, 1);
    assert.throws(() => liveTV.onNow().decode({ ...fixture("tv_on_now"), page: { has_more: true } }), WireError);
    assert.equal(liveTV.capabilityDetails().decode({ ...fixture("tv_capabilities_available"), allowed: undefined }).allowed, false);
});
