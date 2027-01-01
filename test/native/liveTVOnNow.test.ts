import assert from "node:assert/strict";
import { test } from "node:test";
import { OnNow, readLineup } from "../../src/ui/liveTVOnNow.ts";
import { fixture, problem } from "./support/fakeSilo.ts";
import { connected, signIn } from "./support/harness.ts";
import { settle } from "./support/clock.ts";

const path = "/tv/on-now?limit=100";
const page = fixture("tv_on_now");
const slots = page.items as Record<string, unknown>[];
const first = slots[0]!;
const now = first.now as Record<string, unknown>;
const next = first.next as Record<string, unknown>;
const server = Date.parse(String(page.server_time));
const at = (ms: number) => new Date(server + ms).toISOString();
const ok = (items: unknown[], cursor?: string, revision = "a") => ({
    status: 200, body: { ...page, lineup_revision: revision, items, page: { has_more: !!cursor, next_cursor: cursor } },
});

async function rig(refused: () => void = () => assert.fail("unexpected refusal")) {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select((await h.core.profiles.list())[0]!);
    let paints = 0;
    const store = new OnNow(h.core.session, h.clock, () => paints++, refused);
    return { ...h, store, paints: () => paints, paths: () => h.fake.requests.filter(r => r.path.startsWith("/tv/")).map(r => r.path) };
}

test("On Now follows server time through a gap, respects the 20s floor and cancels when covered", async () => {
    const { store, fake, clock, paths } = await rig();
    const short = { ...first, now: { ...now, program: { ...now.program as object, end_at: at(3000) } },
        next: { ...next, program: { ...next.program as object, start_at: at(7000) } } };
    fake.script(path, ok([short]), ok([]));
    await store.refresh();
    assert.equal(store.now, server);
    assert.equal(store.rows[0]?.now?.program.id, "prog-1");
    await clock.advance(3000);
    assert.equal(store.rows.at(0)?.now, undefined);
    await clock.advance(4000);
    assert.equal(store.rows[0]?.now?.program.id, "prog-2");
    await clock.advance(12999);
    assert.deepEqual(paths(), [path]);
    await clock.advance(1);
    assert.deepEqual(paths(), [path, path]);
    assert.equal(store.rows.length, 0);
    store.cover();
    await clock.advance(310000);
    assert.equal(paths().length, 2);
});

test("On Now watches only visible programme ends and off-air starts, retaining cards on failure", async () => {
    const { store, fake, clock, paths } = await rig();
    const waiting = { ...slots[1], next: { ...next, program: { ...next.program as object, start_at: at(21000) } } };
    const hidden = { ...first, now: { ...now, program: { ...now.program as object, end_at: at(20000) } } };
    fake.script(path, ok([hidden, waiting]), problem(404, "not_found", "private"));
    await store.refresh();
    store.visible(new Set(["ch-001"]));
    await clock.advance(20999);
    assert.equal(paths().length, 1);
    await clock.advance(1);
    assert.equal(paths().length, 2);
    assert.equal(store.rows.length, 2);
    assert.equal(store.failed, true);
    store.cover();
});

test("a failed On Now read tries again by itself after exactly 20 seconds", async () => {
    const { store, fake, clock, paths } = await rig();
    const missing = problem(404, "not_found", "private");
    fake.script(path, ok([first]), missing, ok([first, slots[1]]));
    await store.refresh();
    await store.refresh();
    assert.equal(store.failed, true);
    assert.equal(store.rows.length, 1);
    await clock.advance(19999);
    assert.equal(paths().length, 2);
    await clock.advance(1);
    assert.equal(paths().length, 3);
    assert.equal(store.failed, false);
    assert.equal(store.rows.length, 2);
    store.cover();
});

test("both lists restart a changed revision, deduplicate in order and reject cursor loops atomically", async () => {
    const { store, fake, core, paths } = await rig();
    const second = path + "&cursor=x%2Fy";
    fake.script(path, ok([first], "x/y"), ok([slots[1]], "x/y"), ok([first], "x/y"));
    fake.script(second, ok([first], undefined, "b"), ok([slots[1], first]), ok([first], "x/y"));
    await store.refresh();
    await store.refresh();
    assert.equal(store.failed, true);
    assert.deepEqual(store.rows.map(row => row.channel.id), ["ch-001", "ch-000"]);
    assert.deepEqual(paths(), [path, second, path, second, path, second]);
    const channels = fixture("tv_channels_list").items as unknown[];
    fake.script("/tv/channels", ok(channels, "more"));
    fake.script("/tv/channels?cursor=more", ok([...channels, slots[2]!.channel]));
    const lineup = await readLineup(core.session, core.session.authoritySignal);
    assert.deepEqual(lineup.map(channel => channel.id), ["ch-000", "ch-001", "ch-002"]);
    assert.ok(fake.requests.filter(r => r.path.startsWith("/tv/")).every(r => r.headers["x-profile-id"] === "p-owner"));
    store.cover();
});

for (const scheduledOnly of [false, true]) test(`On Now ${scheduledOnly ? "reads every page on a scheduled-only server" : "leaves later pages until they are needed"}`, async () => {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select((await h.core.profiles.list())[0]!);
    const store = new OnNow(h.core.session, h.clock, () => {}, () => assert.fail("unexpected refusal"), {
        listing: () => ({}), accept: () => true, redraw: () => {}, canRefresh: () => true,
        scheduledOnly: () => scheduledOnly, missingCollection: () => {},
    });
    const row = (n: number) => ({ ...first, channel: { ...first.channel as object, id: `ch-${n}` } });
    const tv = () => h.fake.requests.filter(r => r.path.startsWith("/tv/on-now")).map(r => r.path);
    h.fake.script(path, ok([1, 2, 3, 4].map(row), "more"));
    h.fake.script(path + "&cursor=more", ok([row(5)]));
    await store.refresh();
    await settle();
    assert.deepEqual(tv(), scheduledOnly ? [path, path + "&cursor=more"] : [path]);
    assert.equal(store.rows.length, scheduledOnly ? 5 : 4);
    assert.equal(store.complete, scheduledOnly);
    store.cover();
});

test("leaving a pending On Now read ignores even an uncancellable response", async () => {
    const { store, fake, paints, paths, clock } = await rig();
    const held = fake.hold(path, true);
    fake.script(path, ok([first], "never"));
    const pending = store.refresh();
    await settle();
    store.cover();
    held.release();
    await pending;
    await clock.advance(310000);
    assert.deepEqual(paths(), [path]);
    assert.equal(paints(), 0);
    assert.equal(store.loaded, false);
});

const one = "/tv/on-now?channel_id=ch-000&upcoming=5";

for (const firstRead of ["lineup", "station"]) for (const firstAnswer of ["lineup", "station"] as const) {
    test(`On Now starts with the ${firstRead} read and gets the ${firstAnswer} answer first`, async () => {
        const { fake, store, paths } = await rig();
        const entry = (id: string) => ({ ...first, now: { ...now, program: { ...now.program as object, id } } });
        fake.script(path, ok([entry("lineup"), slots[1]]));
        fake.script(one, ok([entry("station")]));
        const holds = { lineup: fake.hold(path, true), station: fake.hold(one, true) };
        let stop!: () => void;
        const lineup = () => { void store.refresh(); };
        const station = () => { stop = store.watch("ch-000"); };
        if (firstRead === "lineup") { lineup(); station(); } else { station(); lineup(); }
        await settle();
        assert.equal(fake.heldReplies, 2);
        holds[firstAnswer].release();
        await settle();
        holds[firstAnswer === "lineup" ? "station" : "lineup"].release();
        await settle();
        assert.equal(store.item("ch-000")?.now?.program.id, firstRead === "lineup" ? "station" : "lineup");
        assert.deepEqual(store.rows.map(r => r.channel.id), ["ch-000", "ch-001"]);
        assert.deepEqual(paths(), firstRead === "lineup" ? [path, one] : [one, path]);
        stop();
        store.cover();
    });
}

for (const code of [403, 404]) test(`a watched ${code} clears stale programmes and checks access once`, async () => {
    let checks = 0;
    const { fake, store, clock, paths } = await rig(() => checks++);
    fake.script(path, ok([first]));
    fake.script(one, problem(code, code === 403 ? "permission_denied" : "not_found", "private"));
    await store.refresh();
    store.cover();
    const stop = store.watch("ch-000");
    await clock.advance(30000);
    assert.equal(store.item("ch-000")?.now, undefined);
    assert.equal(store.item("ch-000")?.next, undefined);
    assert.equal(checks, 1);
    assert.deepEqual(paths(), [path, one]);
    stop();
});

test("a transient watched read keeps the details until the 20 second retry", async () => {
    const { fake, store, clock, paths } = await rig();
    fake.script(path, ok([first]));
    fake.script(one, problem(500, "server_error", "private"), ok([{ ...first, next: undefined }]));
    await store.refresh();
    store.cover();
    const stop = store.watch("ch-000");
    await clock.advance(19999);
    assert.equal(store.item("ch-000")?.next?.program.id, "prog-2");
    assert.deepEqual(paths(), [path, one]);
    await clock.advance(1);
    assert.equal(store.item("ch-000")?.next, undefined);
    assert.deepEqual(paths(), [path, one, one]);
    stop();
});

for (const source of ["filter", "Guide"]) test(`the drawer fills missing ${source} listings once, using the lineup clock`, async () => {
    const { store, fake, core, clock, paths, paints } = await rig();
    const missing = { channel: slots[1]!.channel };
    const outside = { channel: slots[2]!.channel };
    const current = { ...missing, now: { program: { ...now.program as object, channel_id: "ch-001", title: "Matinee", start_at: at(5000) } } };
    fake.script("/tv/channels", ok([first.channel, missing.channel, outside.channel]));
    const stations = await readLineup(core.session, core.session.authoritySignal);
    const seed = source === "filter" ? [first] : [first, missing, outside];
    fake.script(path, ok(seed), { status: 200, body: { ...page, server_time: at(5000), items: [first, current, outside] } });
    await store.refresh();
    store.cover();
    const seen: (string | undefined)[] = [];
    const close = store.watchDrawer(stations, rows => seen.push(rows.get("ch-001")?.now?.program.title));
    await settle();
    assert.deepEqual(paths(), ["/tv/channels", path, path]);
    assert.deepEqual(seen, [undefined, "Matinee"]);
    assert.equal(store.now, server + 5000);
    await clock.advance(20000);
    assert.deepEqual(paths(), ["/tv/channels", path, path], "a confirmed empty schedule does not cause repeated reads");
    assert.equal(paints(), 1);
    close();
});

test("a late drawer refill cannot move the watched station back to the previous programme", async () => {
    const { store, fake, core, paths } = await rig();
    fake.script("/tv/channels", ok([first.channel, slots[1]!.channel]));
    const stations = await readLineup(core.session, core.session.authoritySignal);
    const a = { program: { ...now.program as object, id: "a", end_at: at(10000) } };
    const b = { program: { ...next.program as object, id: "b", start_at: at(10000) } };
    fake.script(one, ok([{ ...first, now: a, next: b }]), {
        status: 200, body: { ...page, server_time: at(10000), items: [{ ...first, now: b, next: undefined }] },
    });
    const stop = store.watch("ch-000");
    await settle();
    fake.script(path, ok(slots));
    const held = fake.hold(path);
    const seen: (string | undefined)[] = [];
    const close = store.watchDrawer(stations, rows => seen.push(rows.get("ch-000")?.now?.program.id));
    await settle();
    assert.equal(fake.heldReplies, 1);
    await store.refreshWatched!();
    held.release();
    await settle();
    assert.deepEqual(seen, ["a", "b", "b"]);
    assert.equal(store.now, server + 10000);
    assert.deepEqual(paths(), ["/tv/channels", one, path, one]);
    close();
    stop();
});

test("the drawer advances the last watched slot while its single refill is still pending", async () => {
    const { store, fake, clock, paths, paints } = await rig();
    const a = { program: { ...now.program as object, id: "a", end_at: at(10000) } };
    const b = { program: { ...next.program as object, id: "b", start_at: at(10000) } };
    const c = { program: { ...b.program, id: "c" } };
    fake.script(one, ok([{ ...first, now: a, next: b }]), {
        status: 200, body: { ...page, server_time: at(10000), items: [{ ...first, now: c, next: undefined }] },
    });
    const stop = store.watch("ch-000");
    await settle();
    const held = fake.hold(one);
    const seen: (string | undefined)[] = [];
    const close = store.watchDrawer(store.rows.map(row => row.channel), rows => seen.push(rows.get("ch-000")?.now?.program.id));
    await clock.advance(9999);
    assert.deepEqual(seen, ["a"]);
    assert.deepEqual(paths(), [one]);
    await clock.advance(1);
    assert.equal(fake.heldReplies, 1);
    assert.deepEqual(seen, ["a", "b"]);
    held.release();
    await settle();
    assert.deepEqual(seen, ["a", "b", "c"]);
    assert.deepEqual(paths(), [one, one]);
    assert.equal(paints(), 0);
    close();
    stop();
});

test("the drawer follows another station through a gap, then refills the lineup once without waking Browse", async () => {
    const { store, fake, clock, paths, paints } = await rig();
    const clip = (title: string, start: number, end: number) => ({
        program: { ...now.program as object, title, channel_id: "ch-001", start_at: at(start), end_at: at(end) },
    });
    const other = { channel: slots[1]!.channel, now: clip("Morning", -1000, 3000), next: clip("Afternoon", 7000, 10000) };
    const fresh = { channel: other.channel, now: clip("Evening", 10000, 70000) };
    fake.script(path, ok([first, other]), {
        status: 200, body: { ...page, server_time: at(10000), items: [slots[2], fresh, { ...first, now: undefined }] },
    });
    fake.script(one, ok([first]));
    await store.refresh();
    store.cover();
    const stop = store.watch("ch-000");
    await settle();
    const seen: (string | undefined)[] = [];
    const close = store.watchDrawer(store.rows.map(row => row.channel), rows => {
        assert.deepEqual([...rows.keys()], ["ch-000", "ch-001"]);
        assert.equal(rows.get("ch-000")?.now?.program.title, "The Glass Horizon");
        seen.push(rows.get("ch-001")?.now?.program.title);
    });
    await clock.advance(3000);
    assert.deepEqual(seen, ["Morning", undefined]);
    await clock.advance(4000);
    assert.equal(seen.at(-1), "Afternoon");
    assert.deepEqual(paths(), [path, one]);
    const held = fake.hold(path);
    await clock.advance(3000);
    assert.equal(seen.at(-1), undefined);
    assert.equal(fake.heldReplies, 1);
    held.release();
    await settle();
    assert.equal(seen.at(-1), "Evening");
    assert.equal(fake.requests.at(-1)?.headers["x-profile-id"], "p-owner");
    close();
    stop();
    await clock.advance(310000);
    assert.deepEqual(paths(), [path, one, path]);
    assert.equal(paints(), 1);
});

for (const [code, reason] of [[403, "permission_denied"], [409, "capability_disabled"]] as const) {
    test(`the drawer reports ${reason} once and does not retry the lineup`, async () => {
        let refusals = 0;
        const { store, fake, clock, paths } = await rig(() => refusals++);
        fake.script(path, ok([first]), problem(code, reason, "private"));
        await store.refresh();
        store.cover();
        const close = store.watchDrawer(store.rows.map(row => row.channel), () => {});
        await clock.advance(300000);
        assert.equal(refusals, 1);
        await clock.advance(20000);
        assert.deepEqual(paths(), [path, path]);
        assert.equal(refusals, 1);
        close();
    });
}

for (const leave of ["close", "Profile change"]) test(`a drawer retries a failed lineup after 20s and discards a held reply on ${leave}`, async () => {
    const { store, fake, core, clock, paths } = await rig();
    const profiles = await core.profiles.list();
    const short = { channel: first.channel, now: { ...now, program: { ...now.program as object, end_at: at(3000) } } };
    fake.script(path, ok([short]), problem(500, "unavailable", "private"), ok([first], "never"));
    await store.refresh();
    store.cover();
    const seen: (string | undefined)[] = [];
    const close = store.watchDrawer(store.rows.map(row => row.channel), rows => seen.push(rows.get("ch-000")?.now?.program.id));
    await clock.advance(3000);
    assert.equal(seen.at(-1), undefined);
    const held = fake.hold(path, true);
    await clock.advance(19999);
    assert.deepEqual(paths(), [path, path]);
    await clock.advance(1);
    assert.equal(fake.heldReplies, 1);
    if (leave === "close") close();
    else core.profiles.select(profiles[1]!);
    const before = seen.length;
    held.release();
    await clock.advance(310000);
    assert.equal(seen.length, before);
    assert.deepEqual(paths(), [path, path, path]);
    close();
});

test("watching uses one Profile-scoped station read, advances cached clips and refills with no next slot", async () => {
    const { store, fake, clock, paths, paints } = await rig();
    const clip = (id: string, start: number, end: number) => ({
        ...now, program: { ...now.program as object, id, start_at: at(start), end_at: at(end) },
    });
    const a = clip("a", 0, 1000), b = clip("b", 1000, 6000), c = clip("c", 6000, 15000);
    fake.script(path, ok([first]));
    fake.script(one, ok([{ ...first, now: a, next: b, upcoming: [b, c] }]), { status: 200, body: {
        ...page, server_time: at(6000), items: [{ ...first, now: c, next: clip("d", 15000, 20000) }],
    } });
    await store.refresh();
    store.cover();
    const announced: (string | undefined)[] = [];
    const stop = store.watch("ch-000", programme => announced.push(programme?.id));
    await settle();
    assert.equal(fake.requests.find(r => r.path === one)?.headers["x-profile-id"], "p-owner");
    assert.equal(store.item("ch-000")?.now?.program.id, "a");
    await clock.advance(1000);
    assert.equal(store.item("ch-000")?.now?.program.id, "b");
    assert.equal(store.item("ch-000")?.next?.program.id, "c");
    await clock.advance(4999);
    assert.deepEqual(paths(), [path, one]);
    await clock.advance(1);
    assert.equal(store.item("ch-000")?.next?.program.id, "d");
    assert.deepEqual(announced, ["prog-2", "b", "c", "d"]);
    stop();
    await clock.advance(300000);
    assert.equal(paints(), 1);
    assert.deepEqual(paths(), [path, one, one]);
});

test("a retired station read cannot overwrite the schedule or arm another timer", async () => {
    const { store, fake, clock, paths } = await rig();
    fake.script(path, ok([first]));
    await store.refresh();
    store.cover();
    const hold = fake.hold(one, true);
    fake.script(one, ok([{ ...first, next: undefined }]));
    const stop = store.watch("ch-000");
    await settle();
    stop();
    hold.release();
    await settle();
    assert.equal(store.item("ch-000")?.next?.program.id, "prog-2");
    await clock.advance(300000);
    assert.deepEqual(paths(), [path, one]);
});
