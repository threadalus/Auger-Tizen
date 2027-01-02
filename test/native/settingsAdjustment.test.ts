import assert from "node:assert/strict";
import { test } from "node:test";
import type { Clock } from "../../src/api/clock.ts";
import type { SettingValue } from "../../src/contracts/v2/settings.ts";
import { KEY_REPEAT_GAP_MS } from "../../src/ui/keys.ts";
import { SETTINGS_HOLD_MS, SETTINGS_REPEAT_MS, SettingsAdjustment, atEdge, neighbor } from "../../src/ui/settingsAdjustment.ts";
import type { Choice } from "../../src/ui/settingsRows.ts";

class FakeClock implements Clock {
    private current = 0;
    private nextId = 1;
    private timers = new Map<number, { at: number; run: () => void }>();

    now(): number { return this.current; }
    schedule(run: () => void, ms: number): () => void {
        const id = this.nextId++;
        this.timers.set(id, { at: this.current + Math.max(0, ms), run });
        return () => { this.timers.delete(id); };
    }
    advance(ms: number): void {
        const target = this.current + ms;
        while (true) {
            let earliest: [number, { at: number; run: () => void }] | undefined;
            for (const entry of this.timers) {
                if (entry[1].at <= target && (earliest === undefined || entry[1].at < earliest[1].at)) earliest = entry;
            }
            if (earliest === undefined) break;
            this.timers.delete(earliest[0]);
            this.current = earliest[1].at;
            earliest[1].run();
        }
        this.current = target;
    }
}

const keyEvent = (repeat = false): KeyboardEvent => ({ repeat } as KeyboardEvent);

function deferred(): { readonly promise: Promise<void>; resolve(): void } {
    let resolve = (): void => undefined;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

test("neighbor steps through discrete choice lists without wrapping and matches case-insensitively", () => {
    const options: readonly Choice[] = [[null, "None"], ["en", "English"], ["pt-BR", "Portuguese"]];
    assert.equal(neighbor(options, null, "left"), undefined);
    assert.equal(neighbor(options, "en", "left")?.[0], null);
    assert.equal(neighbor(options, "pt-br", "left")?.[0], "en");
    assert.equal(neighbor(options, "pt-BR", "right"), undefined);
    assert.equal(neighbor(options, "unknown", "right")?.[0], null);
    assert.equal(neighbor(options, "unknown", "left")?.[0], "pt-BR");
    assert.equal(atEdge(options, null, "left"), true);
    assert.equal(atEdge(options, "pt-BR", "right"), true);
    assert.equal(atEdge(options, "unknown", "left"), false);
    assert.equal(atEdge([], "en", "right"), true);
});

test("ascending numeric neighbor moves off-step values to the next stop without wrapping", () => {
    const opacity5: readonly Choice[] = Array.from({ length: 20 }, (_, i) => [(i + 1) * 5, `${(i + 1) * 5}%`]);
    const opacity0: readonly Choice[] = Array.from({ length: 21 }, (_, i) => [i * 5, `${i * 5}%`]);
    const brightness: readonly Choice[] = Array.from({ length: 19 }, (_, i) => [(i + 2) * 5, `${(i + 2) * 5}%`]);
    assert.equal(neighbor(opacity5, 42, "left", "ascending")?.[0], 40);
    assert.equal(neighbor(opacity5, 42, "right", "ascending")?.[0], 45);
    assert.equal(neighbor(opacity5, 3, "right", "ascending")?.[0], 5);
    assert.equal(neighbor(opacity5, 3, "left", "ascending"), undefined);
    assert.equal(neighbor(opacity5, 5, "left", "ascending"), undefined);
    assert.equal(neighbor(opacity0, 5, "left", "ascending")?.[0], 0);
    assert.equal(neighbor(brightness, 10, "left", "ascending"), undefined);
    assert.equal(neighbor(brightness, 100, "right", "ascending"), undefined);
    assert.equal(neighbor(brightness, 63, "left", "ascending")?.[0], 60);
    assert.equal(neighbor(brightness, 63, "right", "ascending")?.[0], 65);
    assert.equal(atEdge(opacity5, 3, "left", "ascending"), true);
    assert.equal(atEdge(brightness, 105, "right", "ascending"), true);
});

test("descending bitrate neighbor steps from No limit and unlisted caps in order", () => {
    const bitrate: readonly Choice[] = [[null, "No limit"], [200000, "200 Mbps"], [100000, "100 Mbps"], [60000, "60 Mbps"], [1500, "1.5 Mbps"]];
    assert.equal(neighbor(bitrate, null, "left", "descending"), undefined);
    assert.equal(neighbor(bitrate, null, "right", "descending")?.[0], 200000);
    assert.equal(neighbor(bitrate, 99000, "right", "descending")?.[0], 60000);
    assert.equal(neighbor(bitrate, 99000, "left", "descending")?.[0], 100000);
    assert.equal(neighbor(bitrate, 500000, "left", "descending")?.[0], null);
    assert.equal(neighbor(bitrate, 500000, "right", "descending")?.[0], 200000);
    assert.equal(neighbor(bitrate, 500, "right", "descending"), undefined);
    assert.equal(neighbor(bitrate, 500, "left", "descending")?.[0], 1500);
    assert.equal(neighbor(bitrate, 1500, "right", "descending"), undefined);
});

test("SettingsAdjustment previews non-live holds at 300 ms / 120 ms, ignores repeat keydowns and commits once on release", async () => {
    const clock = new FakeClock();
    let renders = 0;
    let saved: SettingValue = "auto";
    const writes: SettingValue[] = [];
    const choices: readonly Choice[] = [["auto", "Auto"], ["2160p", "4K"], ["1080p", "1080p"], ["720p", "720p"], ["480p", "480p"]];
    const adj = new SettingsAdjustment(() => { renders++; }, () => false, clock);
    const register = (): void => {
        adj.controls.set("quality", { choices, current: saved, live: false, save: value => { writes.push(value); saved = value; } });
    };
    register();

    // Tap (< 300 ms) commits once on release.
    assert.equal(adj.down(keyEvent(false), "right", "quality"), true);
    clock.advance(SETTINGS_HOLD_MS - 1);
    assert.deepEqual(writes, []);
    assert.equal(adj.value("quality", saved), "auto");
    adj.up("right");
    await Promise.resolve();
    assert.deepEqual(writes, ["2160p"]);
    register();

    // Hold previews locally (0 writes), ignores both flagged and unflagged repeat keydowns, and saves once on release.
    assert.equal(adj.down(keyEvent(false), "right", "quality"), true);
    clock.advance(SETTINGS_HOLD_MS);
    assert.equal(adj.value("quality", saved), "1080p");
    assert.equal(adj.down(keyEvent(true), "right", "quality"), true);
    assert.equal(adj.down(keyEvent(false), "right", "quality"), true);
    clock.advance(SETTINGS_REPEAT_MS);
    assert.equal(adj.value("quality", saved), "720p");
    clock.advance(SETTINGS_REPEAT_MS);
    assert.equal(adj.value("quality", saved), "480p");
    assert.deepEqual(writes, ["2160p"]);
    assert.ok(renders >= 3);
    adj.up("right");
    await Promise.resolve();
    assert.deepEqual(writes, ["2160p", "480p"]);
});

test("SettingsAdjustment sweeps a long live hold past 1000 ms without cancelling mid-hold, and expires missed releases", async () => {
    const clock = new FakeClock();
    let saved: SettingValue = 5;
    const writes: SettingValue[] = [];
    const choices: readonly Choice[] = Array.from({ length: 20 }, (_, i) => [(i + 1) * 5, `${(i + 1) * 5}%`]);
    const adj = new SettingsAdjustment(() => undefined, () => false, clock);
    const register = (): void => {
        adj.controls.set("appearance-textOpacity", {
            choices, current: saved, live: true, order: "ascending",
            save: value => { writes.push(value); saved = value; register(); },
        });
    };
    register();

    assert.equal(adj.down(keyEvent(false), "right", "appearance-textOpacity"), true);
    // 19 steps take 300 + 18 * 120 = 2460 ms, well past KEY_REPEAT_GAP_MS.
    clock.advance(SETTINGS_HOLD_MS);
    await new Promise(resolve => setTimeout(resolve, 0));
    for (let step = 0; step < 18; step++) {
        clock.advance(SETTINGS_REPEAT_MS);
        await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.equal(saved, 100);
    assert.equal(writes.at(-1), 100);
    assert.equal(writes.length, 19);

    // Missed release after reaching the edge expires after KEY_REPEAT_GAP_MS so a later tap works.
    clock.advance(KEY_REPEAT_GAP_MS + 100);
    assert.equal(adj.down(keyEvent(false), "left", "appearance-textOpacity"), true);
    adj.up("left");
    await Promise.resolve();
    assert.equal(saved, 95);
});

test("SettingsAdjustment ignores rail-entry repeats, cancels unfinished previews, and serializes rapid cross-row edits", async () => {
    const clock = new FakeClock();
    const adj = new SettingsAdjustment(() => undefined, () => false, clock);
    const choices: readonly Choice[] = [["a", "A"], ["b", "B"], ["c", "C"]];
    let savedA: SettingValue = "a";
    let savedB: SettingValue = "a";
    const started: string[] = [];
    const gates: { resolve(): void }[] = [];
    const register = (): void => {
        adj.controls.set("row-a", {
            choices, current: savedA, live: false,
            save: async value => {
                started.push(`a:${String(value)}`);
                const gate = deferred();
                gates.push(gate);
                await gate.promise;
                savedA = value;
                register();
            },
        });
        adj.controls.set("row-b", {
            choices, current: savedB, live: false,
            save: async value => {
                started.push(`b:${String(value)}`);
                const gate = deferred();
                gates.push(gate);
                await gate.promise;
                savedB = value;
                register();
            },
        });
    };
    register();

    // Entering pane via held Right (id: undefined) consumes repeats until released or expired.
    assert.equal(adj.down(keyEvent(false), "right", undefined), false);
    assert.equal(adj.down(keyEvent(true), "right", "row-a"), true);
    assert.equal(adj.down(keyEvent(false), "right", "row-a"), true);
    adj.up("right");
    assert.deepEqual(started, []);

    // Cancelling a hold preview on focus change sends zero writes.
    assert.equal(adj.down(keyEvent(false), "right", "row-a"), true);
    clock.advance(SETTINGS_HOLD_MS);
    assert.equal(adj.value("row-a", savedA), "b");
    adj.focus("row-b");
    assert.equal(adj.value("row-a", savedA), "a");
    adj.up("right");
    assert.deepEqual(started, []);

    // Rapid edits on row-a (b -> c) followed by row-b (b) serialize single-flight in order without overlap.
    adj.down(keyEvent(false), "right", "row-a"); adj.up("right");
    adj.down(keyEvent(false), "right", "row-a"); adj.up("right");
    adj.down(keyEvent(false), "right", "row-b"); adj.up("right");
    assert.deepEqual(started, ["a:b"]);
    gates.shift()!.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(started, ["a:b", "a:c"]);
    gates.shift()!.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(started, ["a:b", "a:c", "b:b"]);
    gates.shift()!.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(savedA, "c");
    assert.equal(savedB, "b");
});

test("SettingsAdjustment drops queued writes on failure, allows a fresh press after a non-blocking error, and aborts when waitReady fails", async () => {
    const clock = new FakeClock();
    let failed = false;
    const writes: SettingValue[] = [];
    const choices: readonly Choice[] = [["off", "Off"], ["auto", "Auto"], ["always", "Always"]];
    const adj = new SettingsAdjustment(() => undefined, () => failed, clock);

    // 1. Failing save stops queued follow-up writes, but a subsequent fresh press still runs.
    let gate = deferred();
    adj.controls.set("mode", {
        choices, current: "auto", live: false,
        save: async value => {
            writes.push(value);
            if (value === "always") { await gate.promise; failed = true; }
            else failed = false;
        },
    });
    adj.down(keyEvent(false), "right", "mode"); adj.up("right");
    adj.down(keyEvent(false), "left", "mode"); adj.up("left");
    assert.deepEqual([...writes], ["always"]);
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([...writes], ["always"], "queued step dropped after failure");
    // Fresh press after non-blocking error still executes.
    adj.down(keyEvent(false), "left", "mode"); adj.up("left");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([...writes], ["always", "off"]);

    // 2. Waiting on an external in-flight operation that fails aborts before calling save.
    failed = false;
    gate = deferred();
    adj.controls.set("mode", {
        choices, current: "auto", live: false,
        waitReady: () => gate.promise,
        save: value => { writes.push(value); },
    });
    adj.down(keyEvent(false), "left", "mode"); adj.up("left");
    failed = true;
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([...writes], ["always", "off"], "aborted when external waitReady failed");
});

test("SettingsAdjustment moves a replaced queued row to the end and runs onSelect immediately", async () => {
    const clock = new FakeClock();
    const adj = new SettingsAdjustment(() => undefined, () => false, clock);
    const first = deferred();
    const order: string[] = [];
    const selected: string[] = [];
    let color: SettingValue = "#000000";
    let style: SettingValue = "box";
    const colors: readonly Choice[] = [["#000000", "Black"], ["#374151", "Dark Gray"], ["#1e3a5f", "Navy"]];
    const styles: readonly Choice[] = [["box", "Box"], ["none", "None"]];
    const sizes: readonly Choice[] = [["large", "Large"], ["xlarge", "X-Large"]];
    const register = (): void => {
        adj.controls.set("appearance-fontSize", {
            choices: sizes, current: "large", live: false,
            save: async value => { order.push(`size:${String(value)}`); await first.promise; },
        });
        adj.controls.set("appearance-backgroundColor", {
            choices: colors, current: color, live: true,
            onSelect: value => { selected.push(`color:${String(value)}`); },
            save: value => { order.push(`color:${String(value)}`); color = value; register(); },
        });
        adj.controls.set("appearance-backgroundStyle", {
            choices: styles, current: style, live: false,
            onSelect: value => { selected.push(`style:${String(value)}`); },
            save: value => { order.push(`style:${String(value)}`); style = value; register(); },
        });
    };
    register();

    // Hold first write in flight, then queue Color -> Style(none) -> Color.
    adj.down(keyEvent(false), "right", "appearance-fontSize"); adj.up("right");
    adj.down(keyEvent(false), "right", "appearance-backgroundColor"); adj.up("right");
    adj.down(keyEvent(false), "right", "appearance-backgroundStyle"); adj.up("right");
    adj.down(keyEvent(false), "right", "appearance-backgroundColor"); adj.up("right");
    assert.deepEqual(selected, ["color:#374151", "style:none", "color:#1e3a5f"], "onSelect fires synchronously on queue");
    assert.deepEqual([...adj.overrides("appearance-").keys()], ["appearance-fontSize", "appearance-backgroundStyle", "appearance-backgroundColor"], "override map follows final edit order");
    first.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(order, ["size:xlarge", "style:none", "color:#1e3a5f"], "replaced color runs after intervening style edit");
});

test("SettingsAdjustment catches rejected save and waitReady promises, drops queued writes and repaints", async () => {
    const clock = new FakeClock();
    let renders = 0;
    const writes: SettingValue[] = [];
    const choices: readonly Choice[] = [["a", "A"], ["b", "B"], ["c", "C"]];
    const adj = new SettingsAdjustment(() => { renders++; }, () => false, clock);
    const gate = deferred();

    adj.controls.set("row", {
        choices, current: "a", live: false,
        save: async value => {
            writes.push(value);
            await gate.promise;
            throw new Error("save failed");
        },
    });
    adj.down(keyEvent(false), "right", "row"); adj.up("right");
    adj.down(keyEvent(false), "right", "row"); adj.up("right");
    const rendersBefore = renders;
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([...writes], ["b"], "queued write dropped after rejection");
    assert.equal(adj.saving("row"), false);
    assert.ok(renders > rendersBefore, "repainted after rejection");

    // Rejected waitReady aborts before calling save and leaves controller idle.
    adj.controls.set("row", {
        choices, current: "a", live: false,
        waitReady: () => Promise.reject(new Error("wait failed")),
        save: value => { writes.push(value); },
    });
    adj.down(keyEvent(false), "right", "row"); adj.up("right");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([...writes], ["b"], "save skipped after rejected waitReady");
    assert.equal(adj.saving("row"), false);
});

test("SettingsAdjustment skips a stale waiting row superseded behind another row without reordering", async () => {
    const clock = new FakeClock();
    const adj = new SettingsAdjustment(() => undefined, () => false, clock);
    let readyGate: { readonly promise: Promise<void>; resolve(): void } | undefined = deferred();
    const order: string[] = [];
    const colors: readonly Choice[] = [["#000000", "Black"], ["#374151", "Dark Gray"], ["#1e3a5f", "Navy"]];
    const styles: readonly Choice[] = [["box", "Box"], ["none", "None"]];
    adj.controls.set("appearance-backgroundColor", {
        choices: colors, current: "#000000", live: true,
        waitReady: () => readyGate?.promise,
        save: value => { order.push(`color:${String(value)}`); },
    });
    adj.controls.set("appearance-backgroundStyle", {
        choices: styles, current: "box", live: false,
        waitReady: () => readyGate?.promise,
        save: value => { order.push(`style:${String(value)}`); },
    });

    // Color(#374151) waits on external waitReady; user queues Style(none) then Color(#1e3a5f).
    adj.down(keyEvent(false), "right", "appearance-backgroundColor"); adj.up("right");
    adj.down(keyEvent(false), "right", "appearance-backgroundStyle"); adj.up("right");
    adj.down(keyEvent(false), "right", "appearance-backgroundColor"); adj.up("right");
    const release = readyGate;
    readyGate = undefined;
    release.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(order, ["style:none", "color:#1e3a5f"], "stale waiting color is skipped while preserving Style -> Color order");
});
