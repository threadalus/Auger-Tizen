// The one automatic speed test: a retest once a learned limit's `retest_after` has passed.
// silo-server playback-api.md and 2026-10-17-buffering-quality.md at 878cd81c,
// silo-apple BandwidthProbeScheduler.swift at 37650bd7.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import type { SpeedTestNetwork } from "../../src/api/bandwidthProbe.ts";
import { operations } from "../../src/api/operations.ts";
import { decodePlaybackConnection } from "../../src/contracts/v2/connectionSpeed.ts";
import { decodePlaybackCapabilities } from "../../src/contracts/v2/playback.ts";
import { ACCURATE_PROBE, ProbeMeter, quickProbe } from "../../src/player/bandwidthProbe.ts";
import { bandwidthReadings, readingsKey } from "../../src/player/bandwidthReadings.ts";
import { speedRetest, SpeedRetest } from "../../src/player/speedRetest.ts";
import { ElementThemeOutput } from "../../src/ui/themeAudioOutput.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { FakeSilo, fixture, type Reply } from "./support/fakeSilo.ts";
import { connected, signIn } from "./support/harness.ts";

const WIFI: SpeedTestNetwork = { online: true, metered: false, transport: "wifi" };
const TARGET_KBPS = 113_750;
/** Bytes in one 500 ms window at the target, and at 48 Mbps. */
const TARGET_WINDOW = Math.ceil((TARGET_KBPS * 500) / 8);
const SLOW_WINDOW = 3_000_000;
const MINUTE = 60_000;
const READ = "GET /playback/connection";
const CAPABILITIES = "GET /playback/capabilities";
const PROBE = "GET /playback/bandwidth-probe?media_path=true&size=100000000";
const REPORT = "POST /playback/bandwidth-probe/results";

afterEach(() => { bandwidthReadings.clear(); });

interface ProbeCase {
    readonly name: string;
    readonly mode: "quick" | "accurate";
    readonly target_kbps?: number;
    readonly chunks: readonly (readonly [number, number])[];
    readonly end?: number;
    readonly expect: { readonly kbps: number; readonly lower_bound: boolean; readonly bytes: number; readonly duration_ms: number; readonly stop: number } | null;
}

test("the meter gives the server's published answer for every probe case", () => {
    const vectors = JSON.parse(readFileSync(new URL("./fixtures/buffering-quality/vectors.json", import.meta.url), "utf8")) as { readonly probe_cases: readonly ProbeCase[] };
    assert.equal(vectors.probe_cases.length, 13);
    for (const probe of vectors.probe_cases) {
        const meter = new ProbeMeter(probe.mode === "quick" ? quickProbe(probe.target_kbps) : ACCURATE_PROBE);
        const chunks = [...probe.chunks];
        let stop: number | undefined;
        // The downloader closes windows on its own clock as well as when bytes arrive.
        for (let t = 0; stop === undefined; t += 50) {
            if (meter.advance(t)) { stop = t; break; }
            while (chunks[0] !== undefined && chunks[0][0] <= t) {
                const [at, bytes] = chunks.shift()!;
                meter.receive(bytes, at);
            }
            if (probe.end !== undefined && t >= probe.end) { meter.transferEnded(probe.end); stop = probe.end; }
        }
        const { expect } = probe;
        assert.deepEqual(meter.result, expect === null ? undefined : { kbps: expect.kbps, lowerBound: expect.lower_bound, bytes: expect.bytes, durationMs: expect.duration_ms }, probe.name);
        if (expect !== null) assert.equal(stop, expect.stop, probe.name);
    }
});

test("a target outside the server's bounds is held to a rate the server accepts", () => {
    assert.equal(quickProbe(1).targetKbps, 100);
    assert.equal(quickProbe(5_000_000).targetKbps, 1_000_000);
});

interface RigOptions {
    readonly capabilities?: Record<string, unknown>;
    /** Bytes that arrive in each 500 ms window after the first. */
    readonly window?: number;
    readonly probe?: () => Reply;
}

async function rig(options: RigOptions = {}) {
    const clock = new ManualClock();
    const fake = new FakeSilo(clock);
    const state = {
        network: WIFI,
        connection: { connection: "remote", learned_limit: null } as Record<string, unknown>,
        /** Probe downloads the app closed before they ended. */
        closed: 0,
    };
    const inner = fake.fetch;
    const paced = async (url: string, init: RequestInit): Promise<Response> => {
        const reply = await inner(url, init);
        if (!url.includes("/playback/bandwidth-probe?") || reply.status !== 200) return reply;
        const window = options.window ?? TARGET_WINDOW;
        let stopped = false;
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                // One byte starts the test's clock, then each window's bytes land in the middle of it.
                controller.enqueue(new Uint8Array(1));
                const send = (): void => {
                    if (stopped) return;
                    controller.enqueue(new Uint8Array(window));
                    clock.schedule(send, 500);
                };
                clock.schedule(send, 750);
            },
            cancel() { stopped = true; state.closed += 1; },
        });
        return new Response(stream, { status: 200 });
    };
    Object.defineProperty(fake, "fetch", { value: paced });
    const h = await connected({ clock, fake });
    await signIn(h);
    const profiles = await h.core.profiles.list();
    const select = (id: string): void => {
        const profile = profiles.find(row => row.id === id);
        assert.ok(profile !== undefined);
        h.core.profiles.select(profile);
    };
    select("p-owner");
    const capabilities = { ...fixture("playback_capability_available"), bandwidth_probe_url: `${fake.origin}/api/v2/playback/bandwidth-probe?media_path=true`, ...options.capabilities };
    fake.extraRoutes.push((method, path) => {
        if (method === "GET" && path === "/playback/capabilities") return { status: 200, body: capabilities };
        if (method === "GET" && path === "/playback/connection") return { status: 200, body: state.connection };
        if (method === "GET" && path.startsWith("/playback/bandwidth-probe?")) return options.probe?.() ?? { status: 200, text: "" };
        if (method === "POST" && path === "/playback/bandwidth-probe/results") return { status: 204 };
        return undefined;
    });
    const retest = new SpeedRetest(clock);
    const session = h.core.session;
    const begin = (): void => { retest.begin(session, () => state.network, true); };
    const advertise = (): void => { retest.capabilitiesRead(session, decodePlaybackCapabilities(capabilities)); };
    begin();
    advertise();
    const before = fake.requests.length;
    return {
        clock, fake, retest, session, state, begin, advertise, select,
        sent: (): string[] => fake.requests.slice(before).map(request => `${request.method} ${request.path}`),
        reports: () => fake.requests.filter(request => request.method === "POST" && request.path === "/playback/bandwidth-probe/results"),
        /** A first-strike limit whose retest falls `ms` from now. */
        limit(ms: number): void {
            const at = clock.now() + ms;
            state.connection = {
                connection: "remote",
                learned_limit: { kbps: 44_000, observed_at: new Date(at - 10 * MINUTE).toISOString(), expires_at: new Date(at + 10 * MINUTE).toISOString() },
                retest_after: new Date(at).toISOString(),
            };
        },
        /** One video, watched for `ms`. */
        async watch(ms = 2 * MINUTE): Promise<void> {
            retest.media("video", true);
            retest.playbackStarting();
            await clock.advance(ms);
            retest.media("video", false);
        },
    };
}

test("the connection document carries retest_after, and an unreadable one is absent", () => {
    assert.equal(decodePlaybackConnection({ connection: "remote", retest_after: "2026-01-02T03:14:05.678Z" }).retestAfter, Date.parse("2026-01-02T03:14:05.678Z"));
    assert.equal(decodePlaybackConnection({ connection: "remote" }).retestAfter, undefined);
    assert.equal(decodePlaybackConnection({ connection: "remote", retest_after: null }).retestAfter, undefined);
    assert.equal(decodePlaybackConnection({ connection: "remote", retest_after: "soon" }).retestAfter, undefined);
});

test("one quick test runs when retest_after passes and is reported as automatic", async () => {
    const r = await rig();
    r.limit(5 * MINUTE);
    await r.watch();
    assert.deepEqual(r.sent(), []);
    await r.clock.advance(4_999);
    assert.deepEqual(r.sent(), []);
    await r.clock.advance(1);
    assert.deepEqual(r.sent(), [READ]);
    await r.clock.advance(3 * MINUTE - 5_001);
    assert.deepEqual(r.sent(), [READ]);
    await r.clock.advance(1);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
    await r.clock.advance(999);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
    await r.clock.advance(1);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, REPORT]);
    assert.deepEqual(r.reports()[0]?.body, { kbps: TARGET_KBPS, bytes: TARGET_WINDOW, duration_ms: 500, transport: "wifi", manual: false, lower_bound: true });
    assert.equal(r.reports()[0]?.headers["x-profile-id"], "p-owner");
    assert.equal(r.state.closed, 1);
    await r.clock.advance(60 * MINUTE);
    assert.equal(r.sent().length, 4);
    assert.equal(r.clock.scheduled, 0);
});

test("a link below the target runs for three seconds and reports its settled rate", async () => {
    const r = await rig({ window: SLOW_WINDOW });
    r.limit(0);
    await r.watch();
    await r.clock.advance(5_000);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
    await r.clock.advance(2_999);
    assert.equal(r.reports().length, 0);
    await r.clock.advance(1);
    assert.deepEqual(r.reports().map(request => request.body), [{ kbps: 48_000, bytes: 6_000_000, duration_ms: 1000, transport: "wifi", manual: false }]);
});

test("a stored result replaces the kept probe and keeps the playback sample", async () => {
    const r = await rig({ window: SLOW_WINDOW });
    r.limit(0);
    r.state.connection.playback_sample = { kbps: 51_200, measured_at: new Date(r.clock.now()).toISOString() };
    await r.watch();
    await r.clock.advance(8_000);
    const key = readingsKey(r.session.http.base.baseUrl, r.session.account?.id, "wifi");
    assert.deepEqual(bandwidthReadings.newest(key), { kbps: 48_000, measuredAt: r.clock.now(), source: "probe" });
    assert.equal(bandwidthReadings.freshEstimateKbps(key, r.clock.now(), 604_800), 51_200);
});

test("no test starts within a minute of a playback start", async () => {
    const r = await rig();
    r.limit(0);
    await r.watch(10_000);
    await r.clock.advance(5_000);
    assert.deepEqual(r.sent(), [READ]);
    await r.clock.advance(44_999);
    assert.deepEqual(r.sent(), [READ]);
    await r.clock.advance(1);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
});

test("a second start inside an open player moves the quiet minute", async () => {
    const r = await rig();
    r.limit(0);
    r.retest.media("video", true);
    r.retest.playbackStarting();
    await r.clock.advance(5 * MINUTE);
    r.retest.playbackStarting();
    await r.clock.advance(20_000);
    r.retest.media("video", false);
    await r.clock.advance(39_999);
    assert.deepEqual(r.sent(), [READ]);
    await r.clock.advance(1);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
});

test("nothing runs while video, an audiobook or theme music plays", async () => {
    for (const source of ["video", "audiobook", {}] as const) {
        const r = await rig();
        r.limit(3 * MINUTE);
        await r.watch();
        await r.clock.advance(5_000);
        r.retest.media(source, true);
        await r.clock.advance(5 * MINUTE);
        assert.deepEqual(r.sent(), [READ]);
        r.retest.media(source, false);
        await r.clock.advance(5_000);
        // Only a video can leave a new limit, so only its end reads again.
        assert.deepEqual(r.sent(), source === "video" ? [READ, READ, CAPABILITIES, PROBE] : [READ, CAPABILITIES, PROBE]);
        r.retest.end();
    }
});

test("a limit that expired while an audiobook played is not retested", async () => {
    const r = await rig();
    r.limit(3 * MINUTE);
    await r.watch();
    await r.clock.advance(5_000);
    r.retest.media("audiobook", true);
    await r.clock.advance(20 * MINUTE);
    r.retest.media("audiobook", false);
    await r.clock.advance(20 * MINUTE);
    assert.deepEqual(r.sent(), [READ]);
    assert.equal(r.clock.scheduled, 0);
});

test("starting playback cancels a running test, reports nothing and never retries that time", async () => {
    const r = await rig();
    r.limit(0);
    await r.watch();
    await r.clock.advance(5_600);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
    r.retest.media("video", true);
    await r.clock.advance(0);
    assert.equal(r.state.closed, 1);
    r.retest.playbackStarting();
    await r.clock.advance(2 * MINUTE);
    r.retest.media("video", false);
    await r.clock.advance(30 * MINUTE);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, READ]);
    assert.equal(r.reports().length, 0);
});

test("a failed test is not repeated for the same retest_after, and a new one gets its own", async () => {
    let status = 503;
    const r = await rig({ probe: () => ({ status, text: "" }) });
    r.limit(0);
    await r.watch();
    await r.clock.advance(2 * MINUTE);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
    await r.watch();
    await r.clock.advance(2 * MINUTE);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, READ]);
    status = 200;
    r.limit(0);
    await r.watch();
    await r.clock.advance(2 * MINUTE);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, READ, READ, CAPABILITIES, PROBE, REPORT]);
});

test("a 429 holds the next automatic test for Retry-After, or 30 seconds without one", async () => {
    for (const [headers, seconds] of [[{ "Retry-After": "300" }, 300], [{}, 30]] as const) {
        let limited = true;
        const r = await rig({ probe: () => limited ? { status: 429, headers, body: { title: "wait" } } : { status: 200, text: "" } });
        r.limit(0);
        await r.watch();
        await r.clock.advance(5_000);
        assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
        limited = false;
        r.limit(0);
        r.retest.online();
        await r.clock.advance(seconds * 1000 - 1);
        assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, READ]);
        await r.clock.advance(1);
        assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, READ, CAPABILITIES, PROBE]);
        assert.equal(r.reports().length, 0);
    }
});

test("Test speed replaces a running retest, holds others off and passes on its 429", async () => {
    const r = await rig();
    r.limit(0);
    await r.watch();
    await r.clock.advance(5_600);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
    const ended = r.retest.testSpeedStarted(r.session);
    await r.clock.advance(0);
    assert.equal(r.state.closed, 1);
    r.limit(0);
    r.retest.online();
    await r.clock.advance(10_000);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
    ended({ kind: "rateLimited", seconds: 90 });
    await r.clock.advance(89_999);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, READ]);
    await r.clock.advance(1);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, READ, CAPABILITIES, PROBE]);
    assert.equal(r.reports().length, 0);
});

test("a 429 holds automatic tests on that server across a Profile change", async () => {
    let limited = true;
    const r = await rig({ probe: () => limited ? { status: 429, headers: { "Retry-After": "300" }, body: { title: "wait" } } : { status: 200, text: "" } });
    r.limit(0);
    await r.watch();
    await r.clock.advance(5_000);
    limited = false;
    r.retest.end();
    r.begin();
    r.advertise();
    r.limit(0);
    r.retest.online();
    await r.clock.advance(299_999);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, READ]);
    await r.clock.advance(1);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE, READ, CAPABILITIES, PROBE]);
});

test("hiding the app drops the held time, and returning reads it again after five seconds", async () => {
    const r = await rig();
    r.limit(4 * MINUTE);
    await r.watch();
    await r.clock.advance(5_000);
    r.retest.visible(false);
    assert.equal(r.clock.scheduled, 0);
    await r.clock.advance(10 * MINUTE);
    assert.deepEqual(r.sent(), [READ]);
    r.retest.visible(true);
    await r.clock.advance(4_999);
    assert.deepEqual(r.sent(), [READ]);
    await r.clock.advance(1);
    assert.deepEqual(r.sent(), [READ, READ, CAPABILITIES, PROBE]);
    r.retest.visible(false);
    await r.clock.advance(MINUTE);
    assert.equal(r.state.closed, 1);
    assert.equal(r.reports().length, 0);
});

test("changing Profile drops the held time and stops a running test", async () => {
    const held = await rig();
    held.limit(4 * MINUTE);
    await held.watch();
    await held.clock.advance(5_000);
    held.retest.end();
    held.begin();
    await held.clock.advance(20 * MINUTE);
    assert.deepEqual(held.sent(), [READ]);

    const running = await rig();
    running.limit(0);
    await running.watch();
    await running.clock.advance(5_600);
    running.retest.end();
    await running.clock.advance(20 * MINUTE);
    assert.deepEqual(running.sent(), [READ, CAPABILITIES, PROBE]);
    assert.equal(running.state.closed, 1);
    assert.equal(running.clock.scheduled, 0);
});

test("a read that answers after the Profile changed is ignored", async () => {
    const r = await rig();
    r.limit(0);
    const hold = r.fake.hold("/playback/connection");
    await r.watch();
    await r.clock.advance(5_000);
    r.retest.end();
    r.begin();
    r.advertise();
    hold.release();
    await r.clock.advance(20 * MINUTE);
    assert.deepEqual(r.sent(), [READ]);
});

test("capabilities from another session cannot withdraw the active Profile's retest", async () => {
    const r = await rig();
    const other = await connected({ clock: r.clock, fake: new FakeSilo(r.clock) });
    const all = fixture("playback_capability_available");
    r.limit(0);
    r.retest.capabilitiesRead(other.core.session, decodePlaybackCapabilities({ ...all, features: (all.features as string[]).filter(feature => feature !== "connection_recovery_v1") }));
    await r.watch();
    await r.clock.advance(5_000);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
});

test("a server without connection_recovery_v1 gets no request from any trigger", async () => {
    const raw = fixture("playback_capability_available");
    const features = (raw.features as string[]).filter(feature => feature !== "connection_recovery_v1");
    for (const capabilities of [{ features }, { bandwidth_probe_automatic: false }, { bandwidth_probe_target_kbps: null }, { bandwidth_probe_url: null }]) {
        const r = await rig({ capabilities });
        r.limit(0);
        await r.watch();
        await r.clock.advance(5 * MINUTE);
        r.retest.visible(false);
        r.retest.visible(true);
        await r.clock.advance(5 * MINUTE);
        r.retest.online();
        await r.clock.advance(5 * MINUTE);
        r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
        await r.clock.advance(20 * MINUTE);
        assert.deepEqual(r.sent(), []);
        assert.equal(r.clock.scheduled, 0);
    }
});

test("automatic tests turned off after the time was read stop the download", async () => {
    const r = await rig();
    r.limit(4 * MINUTE);
    await r.watch();
    await r.clock.advance(5_000);
    r.fake.extraRoutes.unshift((method, path) => method === "GET" && path === "/playback/capabilities"
        ? { status: 200, body: { ...fixture("playback_capability_available"), bandwidth_probe_automatic: false } } : undefined);
    await r.clock.advance(20 * MINUTE);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES]);
});

test("a metered or offline TV neither reads nor tests until it reconnects", async () => {
    for (const network of [{ ...WIFI, metered: true }, { ...WIFI, online: false }]) {
        const r = await rig();
        r.limit(0);
        r.state.network = network;
        await r.watch();
        await r.clock.advance(5 * MINUTE);
        assert.deepEqual(r.sent(), []);
        r.state.network = WIFI;
        r.retest.online();
        await r.clock.advance(5_000);
        assert.deepEqual(r.sent(), [READ, CAPABILITIES, PROBE]);
    }
});

test("a learned limit without retest_after, or a time without a limit, runs no test", async () => {
    const r = await rig();
    r.limit(0);
    const { retest_after, learned_limit, ...rest } = r.state.connection;
    r.state.connection = { ...rest, learned_limit };
    await r.watch();
    await r.clock.advance(20 * MINUTE);
    r.state.connection = { ...rest, retest_after };
    await r.watch();
    await r.clock.advance(20 * MINUTE);
    assert.deepEqual(r.sent(), [READ, READ]);
});

test("the read Settings makes is held without another read, and a cleared limit drops it", async () => {
    const r = await rig();
    r.limit(4 * MINUTE);
    r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    await r.clock.advance(4 * MINUTE - 1);
    assert.deepEqual(r.sent(), []);
    r.retest.connectionRead(r.session, decodePlaybackConnection({ connection: "remote", learned_limit: null }));
    await r.clock.advance(20 * MINUTE);
    assert.deepEqual(r.sent(), []);
    r.limit(4 * MINUTE);
    r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    await r.clock.advance(4 * MINUTE);
    assert.deepEqual(r.sent(), [CAPABILITIES, PROBE]);
});

test("a report answered after Test speed took over cannot bring back the old playback sample", async () => {
    const r = await rig();
    r.limit(0);
    r.state.connection = { ...r.state.connection, playback_sample: { kbps: 200_000, measured_at: new Date(r.clock.now()).toISOString() } };
    await r.watch();
    const hold = r.fake.hold("/playback/bandwidth-probe/results");
    await r.clock.advance(10_000);
    assert.equal(r.reports().length, 1);
    r.retest.testSpeedStarted(r.session);
    const key = readingsKey(r.session.http.base.baseUrl, r.session.account?.id, "wifi");
    bandwidthReadings.adoptMeasured(key, { kbps: 20_000, measuredAt: r.clock.now() });
    hold.release();
    await settle();
    assert.equal(bandwidthReadings.freshEstimateKbps(key, r.clock.now(), 3_600), 20_000);
});

test("an earlier read that answers late cannot replace what Settings read since", async () => {
    const r = await rig();
    r.limit(4 * MINUTE);
    await r.watch();
    const hold = r.fake.hold("/playback/connection");
    await r.clock.advance(5_000);
    assert.deepEqual(r.sent(), [READ]);
    r.retest.connectionRead(r.session, decodePlaybackConnection({ connection: "remote", learned_limit: null }));
    hold.release();
    await settle();
    await r.clock.advance(20 * MINUTE);
    assert.deepEqual(r.sent(), [READ], "the reset limit is not tested");
});

test("a reconnect during a read or a test starts no second one beside it", async () => {
    const r = await rig();
    r.limit(0);
    await r.watch();
    const hold = r.fake.hold("/playback/connection");
    await r.clock.advance(5_000);
    r.retest.online();
    await r.clock.advance(10_000);
    assert.deepEqual(r.sent(), [READ]);
    const download = r.fake.hold("/playback/bandwidth-probe");
    hold.release();
    await settle();
    await r.clock.advance(0);
    assert.deepEqual(r.sent(), [READ, READ, CAPABILITIES, PROBE]);
    r.retest.online();
    await r.clock.advance(6_000);
    assert.deepEqual(r.sent(), [READ, READ, CAPABILITIES, PROBE], "past the settle delay, still one test");
    download.release();
    await settle();
    await r.clock.advance(2_000);
    assert.deepEqual(r.sent(), [READ, READ, CAPABILITIES, PROBE, REPORT, READ]);
});

test("a failed read runs no test, and the next check reads again", async () => {
    const r = await rig();
    r.limit(4 * MINUTE);
    r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    let fails = true;
    r.fake.extraRoutes.unshift((method, path) => fails && method === "GET" && path === "/playback/connection" ? { status: 500, text: "" } : undefined);
    await r.watch(5 * MINUTE);
    await r.clock.advance(4 * MINUTE);
    const failed = r.sent();
    assert.ok(failed.length > 0 && failed.every(line => line === READ), failed.join());
    fails = false;
    r.retest.online();
    await r.clock.advance(5_000);
    assert.deepEqual(r.sent(), [...failed, READ, CAPABILITIES, PROBE]);
});

test("a failed read keeps a retest that is still to come", async () => {
    const r = await rig();
    r.limit(4 * MINUTE);
    r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    r.fake.extraRoutes.unshift((method, path) => method === "GET" && path === "/playback/connection" ? { status: 500, text: "" } : undefined);
    await r.watch(MINUTE);
    await r.clock.advance(3 * MINUTE - 1);
    const failed = r.sent();
    assert.ok(failed.length > 0 && failed.every(line => line === READ), failed.join());
    await r.clock.advance(1);
    assert.deepEqual(r.sent(), [...failed, CAPABILITIES, PROBE]);
});

test("a server that withdraws the feature gets no read and no test", async () => {
    const r = await rig();
    r.limit(4 * MINUTE);
    await r.watch();
    r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    r.retest.online();
    const all = fixture("playback_capability_available");
    r.retest.capabilitiesRead(r.session, decodePlaybackCapabilities({ ...all, features: (all.features as string[]).filter(feature => feature !== "connection_recovery_v1") }));
    await r.clock.advance(20 * MINUTE);
    assert.deepEqual(r.sent(), []);
});

test("a finished Test speed or Reset makes the held answer out of date, so it is read again before any retest", async () => {
    for (const change of ["measured", "notSaved", "reset"] as const) {
        const r = await rig();
        r.limit(4 * MINUTE);
        r.state.connection = { ...r.state.connection, playback_sample: { kbps: 200_000, measured_at: new Date(r.clock.now()).toISOString() } };
        r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
        // The server cleared the limit and the sample. The read Settings owed never came.
        r.state.connection = { connection: "remote" };
        if (change !== "reset") r.retest.testSpeedStarted(r.session)({ kind: change, measurement: { kbps: 20_000, lowerBound: false, bytes: 1, durationMs: 1, transport: "wifi", measuredAt: r.clock.now() } });
        else r.retest.connectionChanged(r.session);
        await r.clock.advance(4_999);
        assert.deepEqual(r.sent(), [], change);
        await r.clock.advance(20 * MINUTE);
        assert.deepEqual(r.sent(), [READ], change);
    }
});

test("a feature that is withdrawn and offered again keeps its retest", async () => {
    const r = await rig();
    r.limit(MINUTE);
    r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    const all = fixture("playback_capability_available");
    r.retest.capabilitiesRead(r.session, decodePlaybackCapabilities({ ...all, features: (all.features as string[]).filter(feature => feature !== "connection_recovery_v1") }));
    await r.clock.advance(2 * MINUTE);
    assert.deepEqual(r.sent(), []);
    r.advertise();
    await r.clock.advance(0);
    assert.deepEqual(r.sent(), [CAPABILITIES, PROBE]);
});

test("a connection read while withdrawn replaces the held answer without scheduling work", async () => {
    const r = await rig();
    r.limit(MINUTE);
    r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    const all = fixture("playback_capability_available");
    r.retest.capabilitiesRead(r.session, decodePlaybackCapabilities({ ...all, features: (all.features as string[]).filter(feature => feature !== "connection_recovery_v1") }));
    r.retest.connectionRead(r.session, decodePlaybackConnection({ connection: "remote", learned_limit: null }));
    assert.equal(r.clock.scheduled, 0);
    r.advertise();
    await r.clock.advance(2 * MINUTE);
    assert.deepEqual(r.sent(), []);
});

test("a connection read from another session does not replace a held answer while withdrawn", async () => {
    const r = await rig();
    const other = await connected({ clock: r.clock, fake: new FakeSilo(r.clock) });
    r.limit(MINUTE);
    r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    const all = fixture("playback_capability_available");
    r.retest.capabilitiesRead(r.session, decodePlaybackCapabilities({ ...all, features: (all.features as string[]).filter(feature => feature !== "connection_recovery_v1") }));
    r.retest.connectionRead(other.core.session, decodePlaybackConnection({ connection: "remote", learned_limit: null }));
    r.advertise();
    await r.clock.advance(MINUTE);
    assert.deepEqual(r.sent(), [CAPABILITIES, PROBE]);
});

test("a retest that finds the feature withdrawn stops later reads too", async () => {
    const r = await rig();
    r.limit(0);
    const { features, ...rest } = fixture("playback_capability_available");
    r.fake.extraRoutes.unshift((method, path) => method === "GET" && path === "/playback/capabilities" ? { status: 200, body: { ...rest, features: (features as string[]).filter(feature => feature !== "connection_recovery_v1") } } : undefined);
    await r.watch();
    await r.clock.advance(5_000);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES]);
    r.retest.online();
    await r.clock.advance(20 * MINUTE);
    assert.deepEqual(r.sent(), [READ, CAPABILITIES]);
});

test("a read that was on its way when the limit was reset cannot bring the limit back", async () => {
    const r = await rig();
    r.limit(4 * MINUTE);
    await r.watch();
    const hold = r.fake.hold("/playback/connection");
    await r.clock.advance(5_000);
    r.retest.connectionChanged(r.session);
    hold.release();
    await settle();
    r.fake.extraRoutes.unshift((method, path) => method === "GET" && path === "/playback/connection" ? { status: 500, text: "" } : undefined);
    await r.clock.advance(20 * MINUTE);
    const sent = r.sent();
    assert.ok(sent.length > 1 && sent.every(line => line === READ), sent.join());
});

test("a Test speed result that arrives after another Profile opened still lets that Profile's retest run", async () => {
    for (const kind of ["measured", "notSaved"] as const) {
        const r = await rig();
        r.limit(4 * MINUTE);
        const other = await connected({ clock: r.clock, fake: new FakeSilo(r.clock) });
        const ended = r.retest.testSpeedStarted(other.core.session);
        r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
        ended({ kind, measurement: { kbps: 20_000, lowerBound: false, bytes: 1, durationMs: 1, transport: "wifi", measuredAt: r.clock.now() } });
        await r.clock.advance(4 * MINUTE - 1);
        assert.deepEqual(r.sent(), [], kind);
        await r.clock.advance(1);
        assert.deepEqual(r.sent(), [CAPABILITIES, PROBE], kind);
    }
});

test("a time beyond the browser's longest timer waits instead of firing at once", async () => {
    const r = await rig();
    const waits: number[] = [];
    const schedule = r.clock.schedule.bind(r.clock);
    r.clock.schedule = (fn, ms) => { waits.push(ms); return schedule(fn, ms); };
    r.limit(40 * 24 * 60 * MINUTE);
    r.retest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    await r.clock.advance(40 * 24 * 60 * MINUTE - 1);
    assert.deepEqual(r.sent(), []);
    await r.clock.advance(1);
    assert.deepEqual(r.sent().filter(line => line !== "POST /auth/refresh"), [CAPABILITIES, PROBE]);
    // A browser timer of 2^31 ms or more fires at once.
    assert.ok(Math.max(...waits) < 2 ** 31);
});

test("reportBandwidthProbe sends manual false for an automatic result", () => {
    const spec = operations.reportBandwidthProbe({ kbps: 1000, bytes: 1, duration_ms: 1, transport: "wifi", manual: false });
    assert.deepEqual(spec.body, { kbps: 1000, bytes: 1, duration_ms: 1, transport: "wifi", manual: false });
});

test("theme music holds the app's retest off until its audio stops", async t => {
    const r = await rig();
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: r.clock.now() });
    speedRetest.begin(r.session, () => WIFI, true);
    t.after(() => { speedRetest.end(); });
    speedRetest.capabilitiesRead(r.session, decodePlaybackCapabilities({ ...fixture("playback_capability_available"), bandwidth_probe_url: `${r.fake.origin}/api/v2/playback/bandwidth-probe?media_path=true` }));
    r.limit(0);
    speedRetest.connectionRead(r.session, decodePlaybackConnection(r.state.connection));
    const audio = { addEventListener() {}, removeEventListener() {}, play: async () => undefined, pause() {}, load() {}, removeAttribute() {}, currentTime: 0, volume: 0, loop: false, preload: "auto", src: "" } as const;
    const theme = new ElementThemeOutput({ url: "https://silo.example.test/theme.mp3", converted: false } as ConstructorParameters<typeof ElementThemeOutput>[0], { ...audio });
    theme.play();
    t.mock.timers.tick(5 * MINUTE);
    await settle();
    assert.deepEqual(r.sent(), []);
    theme.tearDown();
    t.mock.timers.tick(4_999);
    await settle();
    assert.deepEqual(r.sent(), []);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(r.sent(), [CAPABILITIES, PROBE]);
});
