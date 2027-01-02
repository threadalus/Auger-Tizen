import assert from "node:assert/strict";
import { test } from "node:test";
import { GROUP_MARGIN, RemoteAim, RemoteClock, RemoteFollowing, RemoteHold, RemoteLine, type RemoteScreen } from "../../src/player/remoteTiming.ts";

// Ported from silo-apple b4e4855e, SiloRemoteTimingTests.swift, for a player that only starts the frame it is parked on.
const START = 1_000;
const LEAD = 0.33;
const near = (actual: number, expected: number, message?: string): void => assert.ok(Math.abs(actual - expected) < 0.001, `${message ?? ""} ${actual} is not ${expected}`);

/** A step every 60 ms and a report every 240 ms. */
function follow(player: { position: number; lateness?: number; load?: number; lands?: (target: number, from: number) => number; following?: RemoteFollowing }, leader: (now: number) => number, seconds: number, duration = 5_000) {
    const following = player.following ?? new RemoteFollowing(), line = new RemoteLine();
    if (!player.following) following.cued();
    const starts: number[] = [], parks: { readonly at: number; readonly position: number }[] = [];
    let { position } = player, offset: number | undefined, readyAt = 0, startsAt: number | undefined, nextReport = START, sent = 0, now = START;
    const at = (): number => offset === undefined ? position : now + offset;
    for (; now < START + seconds; now += 0.06) {
        if (startsAt !== undefined && now >= startsAt) {
            offset = position - startsAt - (player.lateness ?? 0);
            startsAt = undefined;
        }
        if (now >= nextReport) {
            // No two reports are quite the same.
            line.add(leader(now) - now + (++sent % 2 === 0 ? 0.0001 : 0), now);
            nextReport += 0.24;
        }
        const screen: RemoteScreen = { position: at(), isRolling: offset !== undefined, isReady: now >= readyAt, lead: LEAD };
        const step = following.step(line, screen, duration, now);
        if (step.kind === "start") {
            assert.ok(step.when >= now + LEAD - 0.001, "a start needs its notice");
            startsAt = step.when;
            starts.push(position);
        } else if (step.kind === "park") {
            position = player.lands?.(step.position, at()) ?? step.position;
            offset = undefined;
            readyAt = now + (player.load ?? 0.65);
            parks.push({ at: now - START, position });
        }
    }
    return { drift: leader(now) - at(), starts, parks };
}

test("a seek that lands on a later keyframe is waited for, not repeated", () => {
    // A converted stream lands 2 s past its target, an original file on the next keyframe.
    for (const [lands, load] of [[(target: number) => target + 2, 0.9], [(target: number) => Math.ceil(target / 10.4) * 10.4, 2.9]] as const) for (const start of [100, 103, 107]) {
        const result = follow({ position: start, lands, load }, now => now + start + 0.4 - START, 60);
        assert.ok(result.parks.length <= 2, `${result.parks.length} seeks from ${start}`);
        assert.equal(result.starts.length, 1);
        near(result.drift, 0);
    }
});

test("a TV whose seeks go nowhere plays on instead of standing still", () => {
    const result = follow({ position: 100, lands: (_target, from) => from }, now => now + 103 - START, 60);
    assert.ok(result.starts.length >= 2, `${result.starts.length} starts`);
    // Three seeks, a start, then eight seconds or more of film before the next one.
    assert.ok(result.parks[3]!.at - result.parks[2]!.at > 8, `${result.parks[3]!.at - result.parks[2]!.at} s`);
});

test("a title of unknown length is kept in step", () => {
    assert.equal(follow({ position: 100 }, now => now + 100.4 - START, 60, 0).parks.length, 1);
});

test("a TV stays within 50 ms of its leader after one correction", () => {
    for (const [lateness, seeks] of [[0, 1], [0.03, 1], [0.08, 3]] as const) {
        // It stopped where the leader was a moment ago.
        const result = follow({ position: 100, lateness }, now => now + 100.4 - START, 600);
        near(result.drift, lateness);
        assert.ok(result.parks.length <= seeks, `${result.parks.length} seeks for ${lateness}`);
        assert.equal(result.starts.length, result.parks.length, "each one ends in a start");
    }
});

test("a TV never gives up on its leader: it waits longer after each miss and allows more", () => {
    // Every start lands a second late, which no tolerance allows.
    const { parks } = follow({ position: 100, lateness: 1 }, now => now + 100.4 - START, 400);
    assert.ok(parks.length > 5, `${parks.length} tries`);
    const gaps = parks.slice(1).map((park, index) => park.at - parks[index]!.at);
    for (const [index, least] of [1, 8, 16, 32, 60].entries()) assert.ok(gaps[index]! >= least, `${gaps[index]} s before try ${index + 2}`);
    assert.ok(gaps.every(gap => gap < 64));
    // 0.3 s late is inside the fourth step, so it settles there.
    assert.equal(follow({ position: 100, lateness: 0.3 }, now => now + 100.4 - START, 400).parks.length, 4);
});

test("a joining TV holds its first frame until the leader reaches it", () => {
    const result = follow({ position: 105 }, now => now + 100 - START, 8);
    assert.deepEqual(result.starts, [105]);
    assert.deepEqual(result.parks, []);
    near(result.drift, 0);
});

test("a TV starts once the leader plays, not while it still lands", () => {
    // The leader says 100 until its picture moves, 1.3 seconds later.
    const result = follow({ position: 101.5 }, now => 100 + Math.max(0, now - START - 1.3), 10);
    assert.deepEqual(result.starts, [101.5]);
    near(result.drift, 0);
});

test("after a group seek a TV is in time for its frame", () => {
    for (const delay of [1, 1.08, 1.16, 1.24]) {
        const frame = 100 + GROUP_MARGIN;
        const result = follow({ position: frame }, now => 100 + Math.max(0, now - START - delay), 5);
        assert.deepEqual(result.starts, [frame], String(delay));
        near(result.drift, 0);
    }
});

test("a TV seeks nowhere near the end, where nothing is left to be in step for", () => {
    const result = follow({ position: 100 }, now => now + 199 - START, 20, 200);
    assert.deepEqual(result.parks, []);
    assert.deepEqual(result.starts, [100]);
});

test("a hold needs its leader and never lasts", () => {
    let hold = new RemoteHold(100);
    assert.equal(hold.isOver(100.9), false);
    assert.equal(hold.isOver(101.1), true, "nobody asked for it again");
    for (let now = 100; now <= 111.5; now += 0.5) hold.renew(now);
    assert.equal(hold.isOver(111.9), false);
    hold.renew(112.5);
    assert.equal(hold.isOver(112.5), true, "the leader takes too long");
    hold = new RemoteHold(0);
    for (let now = 0; now <= 10; now += 0.5) hold.renew(now, true);
    for (let now = 10.5; now <= 21.5; now += 0.5) hold.renew(now);
    assert.equal(hold.isOver(21.5), false, "its own load does not count");
    hold = new RemoteHold(0);
    for (let now = 0; now <= 25; now += 0.5) hold.renew(now, true);
    assert.equal(hold.isOver(25), false);
    hold.renew(25.5, true);
    assert.equal(hold.isOver(25.5), true, "its own seek never lands");
});

test("the fastest trips tell the server's clock even minutes later", () => {
    const clock = new RemoteClock();
    assert.equal(clock.isKnown, false);
    for (let i = 0; i < 3; i++) clock.record(i, i + 5.02, i + 0.04);
    near(clock.offset, 5);
    for (let i = 10; i < 100; i++) clock.record(i, i + 5.02, i + 0.12);
    near(clock.offset, 5);
    clock.record(100, -3_494.98, 100.04);
    near(clock.offset, -3_595, "another server");
});

test("a slow connection is not asked for the time again and again", () => {
    const clock = new RemoteClock();
    assert.equal(clock.isStale(0), true);
    clock.record(0, 7, 8);
    assert.equal(clock.isStale(9), false);
    assert.equal(clock.isKnown, false, "too slow to tell");
    clock.record(10, 16, 12);
    near(clock.offset, 5);
    assert.equal(clock.isStale(133), true);
});

test("the newest report is the line, and a moving one is not steady", () => {
    const line = new RemoteLine();
    for (const [offset, now] of [[9.96, 1], [10, 1.2], [10, 1.4]] as const) line.add(offset, now);
    assert.equal(line.offset, 10);
    assert.equal(line.isSteady, true);
    line.add(9, 2);
    assert.equal(line.isSteady, false, "it stalled for a second");
    line.add(9.0003, 2.1);
    assert.equal(line.isSteady, false, "too close to tell");
    line.add(9.0001, 2.3);
    assert.equal(line.isSteady, true);
});

test("a late report does not look like a leader that plays", () => {
    const line = new RemoteLine();
    for (let i = 0; i < 5; i++) line.add(700 - i * 0.3, i * 0.3);
    for (const now of [1.4, 1.6, 1.8, 2]) line.add(698.8, now);
    assert.equal(line.isSteady, false, "the same report for 0.8 seconds");
    line.add(698, 2.1);
    line.add(698.0004, 2.4);
    assert.equal(line.isSteady, true, "two reports that agree");
    line.reset();
    for (const now of [3, 3.6, 4.1]) line.add(700, now);
    assert.equal(line.isSteady, true);
});

test("where a leader was sent is no report", () => {
    const line = new RemoteLine();
    line.reset(650);
    for (const [offset, now] of [[650.004, 50], [650, 50.25]] as const) line.add(offset, now);
    assert.equal(line.add(649.97, 50.4), true, "its first word");
    assert.equal(line.isSteady, false);
    line.add(649.7, 50.7);
    assert.equal(line.isSteady, false, "it still loads");
    line.add(649.2, 50.9);
    line.add(649.2004, 51.1);
    assert.equal(line.isSteady, true);
});

test("the aim allows for the film and the connection", () => {
    const aim = new RemoteAim(100, 2, 120_000);
    near(aim.position(65_000, 10) - aim.position(8_000, 10), 6 * 57 / 120);
    near(aim.position(undefined, 10), 112.4);
    near(new RemoteAim(100, 2, 5_000).position(65_000, 10), 120.4, "no one looks at a still picture for a minute");
    const frame = aim.position(8_000, 10);
    near(aim.setupUntil(frame, 8_000, 13 + 6 * 8 / 120)!, 3);
    assert.equal(new RemoteAim(100, 2, undefined).setupUntil(112, 65_000, 20), undefined);
});
