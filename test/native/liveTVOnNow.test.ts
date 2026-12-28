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

async function rig() {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select((await h.core.profiles.list())[0]!);
    let paints = 0;
    const store = new OnNow(h.core.session, h.clock, () => paints++, () => assert.fail("unexpected refusal"));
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
