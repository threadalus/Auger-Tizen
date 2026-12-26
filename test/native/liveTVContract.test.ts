import assert from "node:assert/strict";
import { test } from "node:test";
import { liveTV } from "../../src/api/liveTVOperations.ts";
import { decodeProblem, WireError } from "../../src/contracts/v2/wire.ts";
import { DiagnosticsCollector, redactDiagnosticText } from "../../src/diagnostics.ts";
import { fixture } from "./support/fakeSilo.ts";

test("TV requires an allowed Profile and live support, and selects only listed playable live channels", () => {
    const capability = liveTV.capabilities();
    assert.equal(capability.path, "/tv/capabilities");
    const available = fixture("tv_capabilities_available");
    assert.equal(capability.decode(available), false, "this fixture supports scheduled channels only");
    assert.equal(capability.decode({ ...available, supported_modes: ["live"] }), true);
    assert.equal(capability.decode({ ...fixture("tv_capabilities_disabled"), supported_modes: ["live"] }), false);
    assert.equal(capability.decode({ ...available, supported_modes: ["live"], allowed: false }), false);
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
