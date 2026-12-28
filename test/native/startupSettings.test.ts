// PlayerSettings.refreshFromServerIfStale (silo-apple e7a40904): when a repeat Play may reuse the last full startup settings read.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlayerSettingsFlusher } from "../../src/player/playerSettingsFlusher.ts";
import { STARTUP_SETTINGS_FRESH_MS, type StartupSettings, StartupSettingsCache } from "../../src/player/startupSettings.ts";

const SETTINGS: StartupSettings = {
    promptSeconds: 30, nextUpEnabled: true, introMode: "ask", skipRecap: false, skipCredits: false, bufferingMode: "always",
    autoNextSupported: true, autoNext: true, hdrEnabled: false, seekIntervals: { backward: 10, forward: 30 }, qualityPreference: "auto", bandwidthCapKbps: undefined,
};

/** A clock the test sets, forward or back. */
class SetClock {
    private time = Date.parse("2026-01-02T03:04:05.678Z");
    now(): number { return this.time; }
    set(time: number): void { this.time = time; }
    schedule(): () => void { return () => undefined; }
}

function rig(): { clock: SetClock; cache: StartupSettingsCache; flusher: { pending: boolean; changed: () => void; committed: () => void; listeners: number }; scope: { value: string } } {
    const clock = new SetClock();
    const scope = { value: "[\"server\",\"account\",\"profile\"]" };
    const flusher = { pending: false, changed: () => undefined as void, committed: () => undefined as void, listeners: 0 };
    const stub = {
        get hasPendingWrites() { return flusher.pending; },
        subscribe(listener: () => void) { flusher.changed = listener; flusher.listeners++; return () => { flusher.listeners--; }; },
        onCommit(listener: () => void) { flusher.committed = listener; flusher.listeners++; return () => { flusher.listeners--; }; },
    } as unknown as PlayerSettingsFlusher;
    return { clock, cache: new StartupSettingsCache(clock, () => scope.value, stub), flusher, scope };
}

test("a full read is reused for 300 seconds in its scope, then read again", () => {
    const { clock, cache } = rig();
    assert.equal(STARTUP_SETTINGS_FRESH_MS, 300_000);
    assert.equal(cache.fresh(), undefined, "nothing is cached before the first read");
    cache.store(cache.begin(), SETTINGS);
    assert.deepEqual(cache.fresh(), SETTINGS);
    clock.set(clock.now() + 299_999);
    assert.deepEqual(cache.fresh(), SETTINGS, "still inside the window");
    clock.set(clock.now() + 1);
    assert.equal(cache.fresh(), undefined, "at 300 s the next Play reads again");
});

test("another scope, a local write owed or a clock that moved back never reuses the read", () => {
    const { clock, cache, flusher, scope } = rig();
    cache.store(cache.begin(), SETTINGS);
    scope.value = "[\"server\",\"account\",\"other-profile\"]";
    assert.equal(cache.fresh(), undefined, "another profile's read is not this one's");
    scope.value = "[\"server\",\"account\",\"profile\"]";
    flusher.pending = true;
    assert.equal(cache.fresh(), undefined, "a write still owed to the server outdates it");
    flusher.pending = false;
    assert.deepEqual(cache.fresh(), SETTINGS);
    clock.set(clock.now() - 1);
    assert.equal(cache.fresh(), undefined, "a clock that moved back cannot vouch for its age");
});

test("a read that starts retires the stamp, and only the newest read in the same scope stores", () => {
    const { cache, scope } = rig();
    cache.store(cache.begin(), SETTINGS);
    const older = cache.begin();
    assert.equal(cache.fresh(), undefined, "a refresh under way retires the stamp until it completes");
    const newer = cache.begin();
    cache.store(older, { ...SETTINGS, promptSeconds: 10 });
    assert.equal(cache.fresh(), undefined, "a superseded read cannot vouch for the newer one");
    cache.store(newer, SETTINGS);
    assert.deepEqual(cache.fresh(), SETTINGS);
    const switched = cache.begin();
    scope.value = "[\"server\",\"account\",\"other-profile\"]";
    cache.store(switched, SETTINGS);
    assert.equal(cache.fresh(), undefined, "a read whose scope changed while it ran is not stored");
    scope.value = "";
    cache.store(cache.begin(), SETTINGS);
    assert.equal(cache.fresh(), undefined, "no scope, no stamp");
});

test("any player setting this TV queues or commits, or a clear, retires the read; destroy stops listening", () => {
    const { cache, flusher } = rig();
    cache.store(cache.begin(), SETTINGS);
    flusher.changed();
    assert.equal(cache.fresh(), undefined, "a queued or held write");
    cache.store(cache.begin(), SETTINGS);
    flusher.committed();
    assert.equal(cache.fresh(), undefined, "a committed write");
    cache.store(cache.begin(), SETTINGS);
    cache.clear();
    assert.equal(cache.fresh(), undefined, "Settings closed");
    const inFlight = cache.begin();
    cache.clear();
    cache.store(inFlight, SETTINGS);
    assert.equal(cache.fresh(), undefined, "a clear invalidates an in-flight startup read token");
    assert.equal(flusher.listeners, 2);
    cache.destroy();
    assert.equal(flusher.listeners, 0);
});
