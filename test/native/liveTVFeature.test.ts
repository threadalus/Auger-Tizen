import assert from "node:assert/strict";
import { test } from "node:test";
import { LiveTVFeature } from "../../src/ui/liveTVFeature.ts";
import { connected, signIn } from "./support/harness.ts";
import { settle } from "./support/clock.ts";
import { fixture, problem } from "./support/fakeSilo.ts";

test("a new access event retires older reads even if the replacement fails", async () => {
    const h = await connected();
    await signIn(h);
    const [owner] = await h.core.profiles.list();
    h.core.profiles.select(owner!);
    const store = new LiveTVFeature(h.core.session, () => {});
    const probe = "/tv/capabilities";
    const failure = problem(503, "unavailable", "private");
    h.fake.script(probe, { status: 200, body: fixture("tv_capabilities_available") },
        { status: 200, body: fixture("tv_capabilities_disabled") }, failure, failure);
    await store.refresh();
    const held = h.fake.hold(probe, true);
    const old = store.refresh();
    await settle();
    const latest = store.recheck();
    await h.clock.advance(15000);
    await latest;
    held.release();
    await old;
    assert.equal(h.fake.requests.filter(r => r.path === probe).length, 4);
    assert.equal(store.enabled, true);
    store.destroy();
});

test("a late station denial cannot stop a new channel, a new visit or a new Authority", async () => {
    const h = await connected();
    await signIn(h);
    const [owner] = await h.core.profiles.list();
    h.core.profiles.select(owner!);
    const store = new LiveTVFeature(h.core.session, () => {});
    const allowed = { status: 200, body: fixture("tv_capabilities_available") };
    h.fake.script("/tv/capabilities", allowed, allowed, allowed, allowed);
    await store.refresh();
    const path = "/tv/on-now?channel_id=a&upcoming=5";
    const denied = problem(404, "not_found", "TV channel not found.");
    h.fake.script(path, denied, denied, denied);
    for (const next of ["b", undefined, "profile"]) {
        store.watch("a");
        const held = h.fake.hold(path, true);
        const pending = store.recheck();
        await settle();
        assert.equal(h.fake.heldReplies, 1);
        if (next === "profile") h.core.session.setProfile({ id: "other", token: undefined }, "profile_selected");
        else store.watch(next);
        held.release();
        await pending;
        assert.equal(store.accessSignal.aborted, next === "profile");
        assert.equal(store.enabled, next !== "profile");
    }
    assert.deepEqual(h.fake.requests.filter(r => r.path === path).map(r => r.headers["x-profile-id"]), ["p-owner", "p-owner", "p-owner"]);
});

test("a late probe cannot undo a newer answer or leave Live enabled for a new Profile", async () => {
    const h = await connected();
    await signIn(h);
    const [owner] = await h.core.profiles.list();
    h.core.profiles.select(owner!);
    const probe = "/tv/capabilities";
    const allowed = { status: 200, body: fixture("tv_capabilities_available") };
    const disabled = { status: 200, body: fixture("tv_capabilities_disabled") };
    const changes: boolean[] = [];
    const store = new LiveTVFeature(h.core.session, enabled => changes.push(enabled));
    h.fake.script(probe, disabled, allowed, problem(404, "not_found", "untrusted"), allowed, disabled);
    const held = h.fake.hold(probe, true);
    const older = store.refresh();
    await settle();
    assert.equal(store.enabled, false);
    await store.refresh();
    held.release();
    await older;
    await store.refresh();
    assert.equal(store.enabled, true);
    const late = h.fake.hold(probe, true);
    const pending = store.refresh();
    await settle();
    h.core.session.setProfile({ id: "other", token: undefined }, "profile_selected");
    late.release();
    await pending;
    assert.equal(store.enabled, false);
    assert.deepEqual(changes, [true, false]);
    const fresh = new LiveTVFeature(h.core.session, () => assert.fail("not allowed"));
    await fresh.refresh();
    assert.equal(fresh.enabled, false);
    assert.deepEqual(h.fake.requests.filter(r => r.path === probe).map(r => r.headers["x-profile-id"]), ["p-owner", "p-owner", "p-owner", "p-owner", "other"]);
    fresh.destroy();
});
