import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePlaybackCapabilities } from "../../src/contracts/v2/playback.ts";
import { fixture, problem } from "./support/fakeSilo.ts";
import { decodeTrickplay, hasTrickplay, thumbnailAt } from "../../src/contracts/v2/trickplay.ts";
import { operations } from "../../src/api/operations.ts";
import { PlaybackController, type PlaybackView } from "../../src/player/controller.ts";
import { SeekThumbnails, type SheetLoader } from "../../src/player/seekThumbnails.ts";
import { connected, signIn } from "./support/harness.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { FakeTrickplay } from "./support/fakeTrickplay.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";

test("playback capability retains the server's trickplay availability feature", () => {
    const base = fixture("playback_capability_available");
    const raw = { ...base, features: ["trickplay_v1"] };
    assert.deepEqual(decodePlaybackCapabilities(raw), {
        state: base.state, allowed: base.allowed, installationId: base.installation_id,
        protocolVersions: base.protocol_versions, features: ["trickplay_v1"],
        bandwidthProbeUrl: base.bandwidth_probe_url, bandwidthProbeTargetKbps: base.bandwidth_probe_target_kbps,
        bandwidthProbeAutomatic: base.bandwidth_probe_automatic, bandwidthProbeMaxAgeSeconds: base.bandwidth_probe_max_age_seconds,
    });
});

const ORIGIN = "https://silo.example.test:9443";
const rawManifest = (): Record<string, unknown> => fixture("get_watch_trickplay_ok");
const decode = (raw: unknown) => decodeTrickplay(raw, "42", ORIGIN);

test("pinned JPEG layout uses source intervals, sheet boundaries and the final valid cell", () => {
    const manifest = decode(rawManifest());
    for (const [seconds, index, sheet, x, y] of [[0, 0, 0, 0, 0], [9.999, 0, 0, 0, 0], [10, 1, 0, 300, 0],
        [999.999, 99, 0, 2700, 1134], [1000, 100, 1, 0, 0], [1235, 123, 1, 900, 252],
        [10190, 1019, 10, 2700, 126], [10200, 1019, 10, 2700, 126], [Number.MAX_VALUE, 1019, 10, 2700, 126]]) {
        assert.ok(seconds !== undefined);
        const tile = thumbnailAt(manifest, seconds);
        assert.ok(tile !== undefined);
        assert.deepEqual([tile.index, tile.sheet, tile.x, tile.y, tile.width, tile.height, tile.sheetWidth, tile.sheetHeight], [index, sheet, x, y, 300, 126, 3000, 1260]);
        assert.ok(tile.url.startsWith(`${ORIGIN}/api/v2/artwork/`));
    }
    for (const seconds of [-1, NaN, Infinity]) assert.equal(thumbnailAt(manifest, seconds), undefined);
});

test("manifest indexes sort, root-relative URLs keep the port and cross-origin signatures stay opaque", () => {
    const raw = rawManifest();
    assert.ok(Array.isArray(raw.sheets));
    const absolute = "https://storage.example.test:8443/a%2Fb.jpg?sig=a%2Fb%2B%3D&exp=2";
    raw.sheets[1] = { index: 1, url: absolute };
    raw.sheets.reverse();
    const value = decode(raw);
    assert.equal(value.sheets[1], absolute);
    assert.equal(value.sheets[0], `${ORIGIN}/api/v2/artwork/trickplay/42/9913/0.9913.jpg?exp=1767409445&sig=a`);
});

test("HTTP servers accept relative and absolute HTTP thumbnail sheets without allowing HTTPS downgrade", () => {
    const origin = "http://silo.example.test:8090";
    const raw = rawManifest();
    assert.ok(Array.isArray(raw.sheets));
    raw.sheets[0] = { index: 0, url: "/first.jpg?sig=a%2Fb" };
    raw.sheets[1] = { index: 1, url: "http://storage.example.test/second.jpg?sig=c%2Bd" };
    const manifest = decodeTrickplay(raw, "42", origin);
    assert.equal(manifest.sheets.length, raw.sheets.length);
    assert.deepEqual(manifest.sheets.slice(0, 2), [
        `${origin}/first.jpg?sig=a%2Fb`,
        "http://storage.example.test/second.jpg?sig=c%2Bd",
    ]);
    assert.throws(() => decode(raw), /trickplay.sheet.url/);
    for (const url of ["http://user:pass@storage.example.test/a.jpg", "/a.jpg#fragment", "/\\evil.example.test/a.jpg", "http:/storage.example.test/a.jpg"]) {
        raw.sheets[0] = { index: 0, url };
        assert.throws(() => decodeTrickplay(raw, "42", origin), /trickplay.sheet.url/);
    }
});

for (const field of ["interval_ms", "thumbnail_width", "thumbnail_height", "tile_columns", "tile_rows", "thumbnail_count"]) {
    test(`manifest rejects invalid ${field}`, () => {
        for (const value of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "10", null]) assert.throws(() => decode({ ...rawManifest(), [field]: value }));
    });
}

test("manifest rejects overflow, mismatched file, bad expiry and incomplete/duplicate/holey indexes", () => {
    for (const bad of [{ tile_columns: Number.MAX_SAFE_INTEGER }, { thumbnail_count: Number.MAX_SAFE_INTEGER }, { file_id: "43" },
        { expires_at: "yesterday" }, { expires_at: "2026-02-30T03:04:05Z" }, { expires_at: "2026-01-02T25:04:05Z" },
        { sheets: [] }, { sheets: [{ index: 0, url: "/s.jpg?sig=a" }] }]) assert.throws(() => decode({ ...rawManifest(), ...bad }));
    for (const index of [0, 12, -1, 1.5]) {
        const raw = rawManifest();
        assert.ok(Array.isArray(raw.sheets));
        raw.sheets[1] = { index, url: "/s.jpg?sig=a" };
        assert.throws(() => decode(raw));
    }
});

for (const url of ["http://storage.example.test/a.jpg?sig=a", "//storage.example.test/a.jpg", "data:image/jpeg;base64,AA==", "a.jpg", "https://user:pass@storage.example.test/a.jpg", "/a.jpg#fragment", "/\\evil.example.test/a.jpg", "https:/storage.example.test/a.jpg", "https:storage.example.test/a.jpg"]) {
    test(`manifest rejects unsupported signed URL ${url.split(":")[0]}`, () => {
        const raw = rawManifest();
        assert.ok(Array.isArray(raw.sheets));
        raw.sheets[0] = { index: 0, url };
        assert.throws(() => decode(raw));
    });
}

test("watch state explicitly opts files in; catalog fields and truthy strings cannot enable thumbnails", () => {
    assert.equal(hasTrickplay(fixture("get_watch_state_ok"), "42"), false);
    const versions = [{ file_id: "42" }, { file_id: "43", trickplay_available: true }, { file_id: "44", trickplay_available: false }, { file_id: "45", trickplay_available: "true" }];
    assert.deepEqual(versions.filter(version => hasTrickplay({ versions }, version.file_id)).map(version => version.file_id), ["43"]);
    assert.equal(hasTrickplay(fixture("list_catalog_item_versions_ok"), "42"), false);
    assert.deepEqual(decodePlaybackCapabilities({ ...fixture("playback_capability_available"), features: undefined }).features, []);
    assert.throws(() => decodePlaybackCapabilities({ ...fixture("playback_capability_available"), features: [1] }));
});

test("typed operations encode the item and effective file exactly once", () => {
    assert.equal(operations.watchTrickplay("movie:/one", "file/42", ORIGIN).path, "/watch/movie%3A%2Fone/trickplay?file_id=file%2F42");
});

/** A download the test answers itself, or one that lands at once. */
class Sheets {
    readonly urls: string[] = [];
    readonly signals: AbortSignal[] = [];
    fail: (url: string) => boolean = () => false;
    holding = false;
    private readonly waiting: (() => void)[] = [];
    readonly load: SheetLoader = (sheet, _clock, signal) => {
        this.urls.push(sheet.url);
        this.signals.push(signal);
        return new Promise((resolve, reject) => {
            const answer = (): void => this.fail(sheet.url) ? reject(new Error("synthetic image failure")) : resolve({} as HTMLImageElement);
            signal.addEventListener("abort", () => reject(new Error("aborted")));
            if (this.holding) this.waiting.push(answer);
            else answer();
        });
    };
    release(): void {
        this.holding = false;
        for (const answer of this.waiting.splice(0)) answer();
    }
    /** Sheet numbers in the order they were asked for. */
    get order(): number[] { return this.urls.map(url => Number(/\/(\d+)\.9913\.jpg/.exec(url)?.[1])); }
}

const ALL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

async function rig(enabled = true) {
    const h = await connected();
    await signIn(h);
    const profiles = await h.core.profiles.list();
    const owner = profiles.find((profile) => profile.id === "p-owner");
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    const playback = new FakePlayback(h.fake);
    const previews = new FakeTrickplay(h.fake, h.clock);
    h.fake.script("/playback/capabilities", { status: 200, body: { ...fixture("playback_capability_available"), features: enabled ? ["trickplay_v1"] : [] } });
    const avplay = new FakeAVPlay();
    const sheets = new Sheets();
    let serial = 0;
    const controller = new PlaybackController({ session: h.core.session, avplay, clock: h.clock, randomBytes: (bytes) => bytes.fill(++serial), loadSheet: sheets.load,
        device: { model: "synthetic", appVersion: "0.0.1" }, exits: { onBack() {}, onEnd() {}, onError() {} } });
    const provider = new SeekThumbnails(h.core.session, h.clock, "movie-1", "42", sheets.load);
    return { h, playback, previews, avplay, controller, sheets, provider, async end() { controller.destroy(); provider.destroy(); await h.clock.advance(0); } };
}

type Rig = Awaited<ReturnType<typeof rig>>;
const liveSignal = (): AbortSignal => new AbortController().signal;

async function open(r: Rig, fileId = "42"): Promise<void> {
    r.controller.play({ contentId: "movie-1", fileId, title: "Synthetic film", startSeconds: 0 });
    await r.h.clock.advance(0);
}

async function play(r: Rig): Promise<void> {
    await open(r);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PLAYING");
}

test("the list and then every sheet load in order once the picture is up, before any press", async () => {
    const r = await rig();
    await open(r);
    assert.equal(r.previews.manifestReads, 0, "nothing competes with the stream's first segments");
    assert.equal(r.sheets.urls.length, 0);
    r.sheets.holding = true;
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    assert.equal(r.previews.manifestReads, 1);
    assert.deepEqual(r.sheets.order, [0], "one sheet at a time");
    r.sheets.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.sheets.order, ALL);
    const calls = r.avplay.calls.slice();
    for (const [seconds, index] of [[0, 0], [1235, 123], [10190, 1019]] as const) assert.equal((await r.controller.seekThumbnail(seconds, liveSignal()))?.index, index);
    assert.equal(r.previews.manifestReads, 1);
    assert.equal(r.sheets.urls.length, 11, "presses ask for nothing more");
    assert.equal(r.previews.watchReads, 2, "the chapter read at the first picture says whether previews exist; the other is the subtitle policy");
    assert.deepEqual(r.avplay.calls, calls, "decoration must never seek, pause or replan");
    await r.end();
});

test("the capability and the effective file both gate the list", async () => {
    for (const [enabled, available, reads] of [[false, true, 0], [true, false, 0], [true, true, 1]] as const) {
        const r = await rig(enabled);
        r.playback.next.push({ effectiveFileId: "43" });
        r.previews.files.set("42", !available);
        r.previews.files.set("43", available);
        await play(r);
        assert.equal(r.previews.manifestReads, reads);
        assert.equal(r.sheets.urls.length, reads * 11);
        assert.equal((await r.controller.seekThumbnail(1235, liveSignal()))?.index, reads ? 123 : undefined);
        if (reads) assert.match(r.h.fake.requests.find((request) => request.path.includes("/trickplay?"))?.path ?? "", /file_id=43$/);
        await r.end();
    }
});

test("quick presses keep a sheet's download, and only the newest shows", async () => {
    const r = await rig();
    r.sheets.holding = true;
    await play(r);
    assert.deepEqual(r.sheets.order, [0]);
    const presses = [5000, 5010, 5020].map(seconds => r.controller.seekThumbnail(seconds, liveSignal()));
    await r.h.clock.advance(0);
    assert.deepEqual(r.sheets.order, [0, 5], "three presses on one sheet share its download");
    assert.ok(r.sheets.signals.every(signal => !signal.aborted), "a newer press cancels nothing");
    r.sheets.release();
    assert.deepEqual((await Promise.all(presses)).map(tile => tile?.index), [undefined, undefined, 502]);
    await r.h.clock.advance(0);
    assert.deepEqual(r.sheets.order, [0, 5, 1, 2, 3, 4, 6, 7, 8, 9, 10], "loading ahead skips the sheet a press fetched");
    await r.end();
});

test("a cancelled press leaves its download for the next one", async () => {
    const r = await rig();
    r.sheets.holding = true;
    await play(r);
    const first = new AbortController();
    const cancelled = r.controller.seekThumbnail(5000, first.signal);
    await r.h.clock.advance(0);
    first.abort();
    const next = r.controller.seekThumbnail(5010, liveSignal());
    r.sheets.release();
    assert.equal(await cancelled, undefined);
    assert.equal((await next)?.index, 501);
    await r.h.clock.advance(0);
    assert.equal(r.sheets.order.filter(sheet => sheet === 5).length, 1);
    await r.end();
});

for (const change of ["seek", "quality"] as const) {
    test(`a ${change} keeps the file's list and sheets`, async () => {
        const r = await rig();
        r.playback.next.push({ availableQualities: [{ label: "720p", bitrate_kbps: 4000, preserves_source: false }] });
        await play(r);
        assert.equal(r.sheets.urls.length, 11);
        if (change === "seek") r.controller.seekBy(10);
        else r.controller.selectQuality("720p");
        assert.equal(await r.controller.seekThumbnail(1245, liveSignal()), undefined, "no preview over a change in flight");
        if (change === "quality") {
            await r.h.clock.advance(0);
            r.avplay.finishPrepare();
            await r.h.clock.advance(0);
        }
        if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo")) r.avplay.finishSeek();
        await r.h.clock.advance(0);
        assert.equal((await r.controller.seekThumbnail(1245, liveSignal()))?.index, 124);
        assert.equal(r.previews.manifestReads, 1);
        assert.equal(r.sheets.urls.length, 11);
        await r.end();
    });
}

for (const end of ["cancel", "file", "profile", "exit", "quality", "physical-seek"] as const) {
    test(`${end} invalidates a late thumbnail without any preview seek`, async () => {
        const r = await rig();
        r.playback.next.push({ availableQualities: [{ label: "720p", bitrate_kbps: 4000, preserves_source: false }] });
        r.sheets.holding = true;
        await play(r);
        const seeks = (): number => r.avplay.calls.filter((call) => call.startsWith("seekTo")).length;
        const before = seeks();
        const press = new AbortController();
        const pending = r.controller.seekThumbnail(1235, press.signal);
        await r.h.clock.advance(0);
        if (end === "cancel") press.abort();
        else if (end === "file") r.controller.play({ contentId: "movie-1", fileId: "43", title: "Other synthetic file", startSeconds: 0 });
        else if (end === "profile") r.h.core.profiles.clear();
        else if (end === "exit") r.controller.back();
        else if (end === "quality") r.controller.selectQuality("720p");
        else r.controller.seekBy(10);
        const stops = end === "file" || end === "profile" || end === "exit";
        assert.ok(r.sheets.signals.every(signal => signal.aborted === stops), stops ? "leaving the file stops its downloads" : "the downloads carry on");
        r.sheets.release();
        await r.h.clock.advance(0);
        assert.equal(await pending, undefined);
        assert.equal(seeks() - before, end === "physical-seek" ? 1 : 0);
        if (end === "physical-seek") r.avplay.finishSeek();
        await r.end();
    });
}

test("the list read keeps the profile, bearer and device headers of the existing session", async () => {
    const r = await rig();
    const profiles = await r.h.core.profiles.list();
    const locked = profiles.find((profile) => profile.id !== "p-owner");
    assert.ok(locked !== undefined);
    const selection = r.h.core.profiles.select(locked);
    assert.equal(selection.status, "pin_required");
    const pin = await r.h.core.profiles.verifyPin(locked.id, "2468");
    assert.equal(pin.status, "verified");
    const provider = new SeekThumbnails(r.h.core.session, r.h.clock, "movie-1", "42", r.sheets.load);
    await provider.start();
    const reads = r.h.fake.requests.filter((request) => request.path.startsWith("/watch/"));
    assert.equal(reads.length, 1);
    assert.equal(reads[0]?.headers["x-profile-id"], locked.id);
    assert.ok(reads[0]?.headers["authorization"]?.startsWith("Bearer "));
    assert.ok(reads[0]?.headers["x-profile-token"]);
    assert.ok(reads[0]?.headers["x-silo-device-id"]);
    provider.destroy();
    await r.end();
});

test("links about to expire are renewed once before a sheet loads, and held sheets stay", async () => {
    const r = await rig();
    r.sheets.fail = url => !url.includes("/0.");
    await r.provider.start();
    assert.equal(r.previews.manifestReads, 2, "the first failure renewed the links; the others fell within its 30 seconds");
    await r.h.clock.advance(90001);
    r.sheets.fail = () => false;
    r.sheets.urls.length = 0;
    const tiles = await Promise.all([r.provider.load(1000, liveSignal(), "chapter"), r.provider.load(2000, liveSignal(), "chapter")]);
    assert.deepEqual(tiles.map(tile => tile?.index), [100, 200]);
    assert.equal(r.previews.manifestReads, 3, "both sheets share one renewal");
    assert.ok(r.sheets.urls.every(url => url.endsWith("sig=synthetic-3")), "and use its links");
    assert.match((await r.provider.load(0, liveSignal()))?.url ?? "", /sig=synthetic-1$/, "a held sheet keeps the address it was loaded from");
    assert.equal(r.sheets.urls.length, 2);
    await r.end();
});

test("a failing sheet is tried once more with new links, then left alone for 30 seconds", async () => {
    const r = await rig();
    r.sheets.fail = url => url.includes("/3.");
    await r.provider.start();
    assert.deepEqual(r.sheets.order, [0, 1, 2, 3, 3, 4, 5, 6, 7, 8, 9, 10], "the rest still load");
    assert.equal(r.previews.manifestReads, 2);
    assert.equal(await r.provider.load(3000, liveSignal()), undefined);
    assert.equal(await r.provider.load(3010, liveSignal()), undefined);
    assert.equal(r.sheets.urls.length, 12, "presses over it ask for nothing");
    assert.equal((await r.provider.load(2000, liveSignal()))?.index, 200);
    r.sheets.fail = () => false;
    await r.h.clock.advance(30001);
    assert.equal((await r.provider.load(3000, liveSignal()))?.index, 300);
    assert.equal(r.sheets.urls.length, 13);
    await r.end();
});

test("offline, each sheet is asked for once and the links are renewed once", async () => {
    const r = await rig();
    r.sheets.fail = () => true;
    await r.provider.start();
    assert.deepEqual(r.sheets.order, [0, 0, ...ALL.slice(1)]);
    assert.equal(r.previews.manifestReads, 2);
    await r.end();
});

test("a renewal that lays the pictures out again replaces every sheet", async () => {
    const r = await rig();
    r.sheets.fail = url => url.includes("/2.") && url.endsWith("sig=synthetic-1");
    r.previews.manifests.push({ status: 200, body: { ...r.previews.manifest(), sheets: r.previews.manifest().sheets } });
    const first = r.previews.manifest();
    r.previews.manifests.length = 0;
    r.previews.manifests.push({ status: 200, body: { ...first, sheets: (first.sheets as { index: number; url: string }[]).map(sheet => ({ ...sheet, url: sheet.url.replace(/sig=.*/, "sig=synthetic-1") })) } },
        { status: 200, body: { ...first, interval_ms: 20000 } });
    await r.provider.start();
    assert.deepEqual(r.sheets.order, [0, 1, 2, ...ALL]);
    assert.equal((await r.provider.load(1000, liveSignal()))?.index, 50);
    await r.end();
});

for (const status of [404, 503]) {
    test(`a list that answers ${status} leaves seeking usable and is read again when the file next starts`, async () => {
        const r = await rig();
        r.previews.manifests.push({ status }, { status });
        await play(r);
        await r.h.clock.advance(1000);
        const reads = status === 503 ? 2 : 1;
        assert.equal(r.previews.manifestReads, reads);
        assert.equal(await r.controller.seekThumbnail(1235, liveSignal()), undefined);
        await r.h.clock.advance(30001);
        assert.equal(await r.controller.seekThumbnail(1245, liveSignal()), undefined);
        assert.equal(r.previews.manifestReads, reads, "a press never reads the list");
        assert.equal(r.sheets.urls.length, 0);
        r.previews.manifests.length = 0;
        r.controller.seekToSeconds(1235);
        assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 1235000");
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
        await r.provider.start();
        assert.equal((await r.provider.load(1245, liveSignal()))?.index, 124);
        await r.end();
    });
}

test("an expired list renews its links before the first sheet", async () => {
    const r = await rig();
    r.previews.manifests.push({ status: 200, body: { ...r.previews.manifest(), expires_at: new Date(r.h.clock.now() - 1).toISOString() } });
    await r.provider.start();
    assert.equal(r.previews.manifestReads, 2);
    assert.deepEqual(r.sheets.order, ALL);
    await r.end();
});

test("leaving the player cancels a list still on its way", async () => {
    const r = await rig();
    const hold = r.h.fake.hold("/watch/movie-1/trickplay");
    const pending = r.provider.start();
    await r.h.clock.advance(0);
    assert.equal(r.h.fake.heldReplies, 1);
    r.provider.destroy();
    await pending;
    assert.equal(r.h.fake.heldReplies, 0);
    assert.equal(r.sheets.urls.length, 0);
    hold.release();
    await r.end();
});

test("chapter pictures use the same sheets and cannot replace a viewer's pending preview", async () => {
    const r = await rig();
    r.sheets.holding = true;
    await play(r);
    const viewer = r.controller.seekThumbnail(80, liveSignal());
    const chapters = [0, 20, 1000].map(seconds => r.controller.seekThumbnail(seconds, liveSignal(), "chapter"));
    await r.h.clock.advance(0);
    assert.deepEqual(r.sheets.order, [0, 1]);
    r.sheets.release();
    assert.deepEqual((await Promise.all(chapters)).map(tile => tile?.index), [0, 2, 100]);
    assert.equal((await viewer)?.index, 8);
    assert.equal(r.previews.manifestReads, 1);
    await r.h.clock.advance(0);
    assert.equal(r.sheets.urls.length, 11);
    await r.end();
});

test("a picture asked for while the list is on its way is drawn once it arrives", async () => {
    const r = await rig();
    const hold = r.h.fake.hold("/watch/movie-1/trickplay");
    await play(r);
    assert.equal(r.h.fake.heldReplies, 1);
    // The Chapters row asks once, in the same view that starts the list.
    const chapters = [0, 20, 1000].map(seconds => r.controller.seekThumbnail(seconds, liveSignal(), "chapter"));
    const press = r.controller.seekThumbnail(1235, liveSignal());
    await r.h.clock.advance(0);
    hold.release();
    await r.h.clock.advance(0);
    assert.deepEqual((await Promise.all(chapters)).map(tile => tile?.index), [0, 2, 100]);
    assert.equal((await press)?.index, 123);
    assert.equal(r.previews.manifestReads, 1);
    assert.equal(r.sheets.urls.length, 11);
    await r.end();
});
