import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeSettingsContract, decodeSettingValue } from "../../src/contracts/v2/settings.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { connected, signIn } from "./support/harness.ts";
import { settle } from "./support/clock.ts";
import { lastChannelWriter } from "../../src/ui/lastChannel.ts";
import { PresentationSettings } from "../../src/ui/presentationSettings.ts";

const key = "tv.last_channel";
const path = "/settings/values/tv.last_channel?scope=profile_device";
const definition = {
    key, introduced_in: 39, persistence: "remote", allowed_scopes: ["profile_device"], resolution_order: ["profile_device", "default"],
    value_schema: { type: "string", min_length: 1, max_length: 64, nullable: true }, default_value: null,
};

test("the last channel is a nullable 1 to 64 character ID on this Profile and device only", () => {
    const decode = (change = {}) => decodeSettingsContract({ api_version: 1, revision: 39, definitions: [{ ...definition, ...change }], option_sets: {} }).definitions;
    assert.deepEqual(decode(), [{ key, profile: false, device: true, client: false, introducedIn: 39, options: [] }]);
    for (const change of [
        { allowed_scopes: ["profile", "profile_device"] }, { resolution_order: ["profile", "default"] },
        { introduced_in: 38 }, { persistence: "local" }, { default_value: "" },
        { value_schema: { ...definition.value_schema, max_length: 65 } }, { value_schema: { ...definition.value_schema, nullable: false } },
    ]) assert.deepEqual(decode(change), []);
    for (const value of [null, "a", "𐀀".repeat(64)]) assert.equal(decodeSettingValue(key, value), value);
    for (const value of ["", "a".repeat(65), 1, true, {}]) assert.throws(() => decodeSettingValue(key, value));
});

async function setup(revision = 39, device = true) {
    const h = await connected();
    await signIn(h);
    const profiles = await h.core.profiles.list();
    h.core.profiles.select(profiles[0]!);
    const settings = new FakeSettings(h.fake);
    settings.revision = revision;
    if (!device) settings.scopes = ["profile"];
    const session = h.core.session;
    const presentation = new PresentationSettings(session, () => {}, h.storage, "test");
    const remember = lastChannelWriter(session, () => presentation.supportsDeviceSetting(key));
    const writes = () => h.fake.requests.filter(r => r.path === path);
    return { ...h, profiles, settings, presentation, remember, writes };
}

for (const leave of ["profile", "logout"] as const) test(`a pending channel save cannot cross a ${leave} change`, async () => {
    const { core, profiles, presentation, remember, fake, writes } = await setup();
    const held = fake.hold("/settings/contract", true);
    presentation.ensure();
    await settle();
    assert.equal(fake.heldReplies, 1);
    remember("before");
    if (leave === "profile") core.profiles.select(profiles[1]!);
    else await core.session.logout();
    held.release();
    await settle();
    assert.equal(writes().length, 0);
});

test("channel saves run in order and skip a repeat after success", async () => {
    const { presentation, remember, fake, writes, settings, core } = await setup();
    const held = fake.hold(path);
    presentation.ensure();
    remember("one");
    await settle();
    assert.equal(fake.heldReplies, 1);
    remember("two");
    remember("two");
    await settle();
    assert.equal(writes().length, 1);
    held.release();
    await settle();
    assert.deepEqual(writes().map(r => r.body), [{ value: "one" }, { value: "two" }]);
    assert.equal(settings.device("p-owner", core.session.http.deviceId).get(key), "two");
    assert.equal(settings.profile().has(key), false);
});

test("a channel passed over while a save is in flight is never written", async () => {
    const { presentation, remember, fake, writes, settings, core } = await setup();
    const held = fake.hold(path);
    presentation.ensure();
    remember("one");
    await settle();
    remember("two");
    remember("three");
    held.release();
    await settle();
    assert.deepEqual(writes().map(r => r.body), [{ value: "one" }, { value: "three" }]);
    assert.equal(settings.device("p-owner", core.session.http.deviceId).get(key), "three");
});

for (const [revision, device] of [[38, true], [39, false]] as const) test(`no extra request at settings revision ${revision} with device scope ${device}`, async () => {
    const { presentation, fake, remember } = await setup(revision, device);
    presentation.ensure();
    await settle();
    const before = fake.requests.length;
    remember("one");
    await settle();
    assert.equal(fake.requests.length, before);
});

test("a lost save answer does not suppress a later return to the previous channel", async () => {
    const { presentation, remember, fake, writes, settings, core } = await setup();
    presentation.ensure();
    remember("one");
    await settle();
    fake.dropNextAnswer(path);
    remember("two");
    await settle();
    const device = settings.device("p-owner", core.session.http.deviceId);
    assert.equal(device.get(key), "two");
    remember("one");
    await settle();
    assert.deepEqual(writes().map(r => r.body?.value), ["one", "two", "one"]);
    assert.equal(device.get(key), "one");
});
