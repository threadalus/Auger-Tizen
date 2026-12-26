import assert from "node:assert/strict";
import { test } from "node:test";
import { builtInAvatars, PROFILE_STYLES, profilePresets } from "../../src/ui/profilePresets.ts";
import { operations } from "../../src/api/operations.ts";
import { decodeProfileCollection, decodeProfileEdit, WireError } from "../../src/contracts/v2/wire.ts";
import { avatarReference, avatarText } from "../../src/ui/profilePicker.ts";
import { fixture } from "./support/fakeSilo.ts";

test("TV avatar batches match the pinned Swift seed order and style IDs", () => {
    assert.deepEqual(PROFILE_STYLES.map(([id]) => id), ["identicon", "initials", "bottts-neutral", "fun-emoji", "pixel-art-neutral"]);
    const batch = profilePresets("fun-emoji", 0);
    assert.equal(batch.length, 18);
    assert.equal(new Set(batch).size, 18);
    assert.equal(batch[0], "preset:dicebear:fun-emoji:pepper-pebble");
    assert.equal(batch[17], "preset:dicebear:fun-emoji:fizzy-puffin");
    assert.equal(profilePresets("fun-emoji", 1)[0], "preset:dicebear:fun-emoji:sprout-sunset");
});

test("the household and the fresh edit read advertise farm pictures independently", () => {
    const household = fixture("list_profiles_ok");
    for (const flag of [undefined, false, true]) {
        const body = { ...household, farm_avatars_supported: flag };
        assert.equal(decodeProfileCollection(body).farmAvatarsSupported, flag === true);
        assert.equal(decodeProfileEdit(body, "p-owner", "p-owner", false).farmAvatarsSupported, flag === true);
    }
});

test("the avatar catalog preserves server order, labels and exact write references", () => {
    const spec = operations.getAvatarCatalog("pt-BR");
    assert.equal(spec.method, "GET");
    assert.equal(spec.path, "/profiles/avatar-catalog?locale=pt-BR");
    assert.equal(spec.retry, "never");
    assert.equal(spec.replayAfterRefresh, false);
    const categories = spec.decode(fixture("get_avatar_catalog_ok"));
    assert.deepEqual(categories.map(group => [group.id, group.label, group.presets.length]), [
        ["animals", "Animals", 28], ["farmers", "Farmers", 24], ["harvest", "Harvest", 4],
        ["buildings", "Buildings", 8], ["machines", "Machines", 8],
    ]);
    assert.deepEqual(categories[4]?.presets[4], {
        reference: "preset:farm-red-tractor", label: "Red tractor", url: "/profile-avatars/farm-red-tractor.png",
    });
});

const cow = { id: "farm-cow", label: "Cow", url: "/profile-avatars/farm-cow.png" };
const animals = { id: "animals", label: "Animals", presets: [cow] };
const signedCow = "/api/v2/profile-avatars/farm-cow.5d41402abc4b2a76b9719d911017c592.png?exp=1&sig=a";

test("the catalog rejects empty, duplicate and unsafe choices before rendering", () => {
    const spec = operations.getAvatarCatalog("en");
    for (const categories of [
        [], null, [null], [{ ...animals, id: " " }], [{ ...animals, label: " " }], [{ ...animals, presets: [] }],
        [animals, { ...animals, presets: [{ id: "farm-cat", label: "Cat", url: "/profile-avatars/farm-cat.png" }] }],
        [animals, { ...animals, id: "another" }], [{ ...animals, presets: [cow, cow] }],
        ...["farm-../cow", "farm--cow", "farm-Cow", "farm-%2fcow", "farm-cow\n", "dicebear:initials:cat"].map(id =>
            [{ ...animals, presets: [{ ...cow, id, url: `/profile-avatars/${id}.png` }] }]),
        ...[{ label: " " }, { url: "/profile-avatars/farm-hen.png" }, { url: "//other.test/cow.png" },
            { url: "https://other.test/profile-avatars/farm-cow.png" }, { url: "/profile-avatars/farm-cow.png?x" }]
            .map(change => [{ ...animals, presets: [{ ...cow, ...change }] }]),
    ]) assert.throws(() => spec.decode({ categories }), WireError);
});

test("only an ID-matched signed picture wins over the static farm PNG, including saved profiles", () => {
    for (const image_url of [signedCow, undefined, "https://other.test" + signedCow, "//other.test/cow",
        signedCow.replace("cow", "hen"), signedCow.replace("5d41", "../private"), signedCow.replace("5d41", "%2fprivate"),
        signedCow.replace("5d41", ""), signedCow.replace(".png", ".svg"), signedCow + "#fragment"]) {
        const categories = operations.getAvatarCatalog("en").decode({ categories: [{ ...animals, presets: [{ ...cow, image_url }] }] });
        const expected = image_url === signedCow ? signedCow : cow.url;
        assert.equal(categories[0]?.presets[0]?.url, expected);
        const saved = { avatar: "preset:farm-cow", avatarUrl: image_url };
        assert.equal(new URL(avatarReference(saved)!, "https://tv.test/prefix/").href, "https://tv.test/prefix" + expected);
        assert.equal(avatarText(saved), undefined);
    }
    for (const avatar of ["preset:farm-../other", "preset:farm-foo%2fbar", "upload:private/revision.webp"]) {
        assert.equal(avatarReference({ avatar, avatarUrl: undefined }), undefined);
        assert.equal(avatarText({ avatar }), undefined);
    }
});

test("farm servers before the catalog get Apple's 40 translated choices in their original groups", () => {
    const groups = builtInAvatars();
    assert.deepEqual(groups.map(group => [group.id, group.presets.map(preset => preset.reference)]), [
        ["animals", ["cow", "hen", "pig", "sheep", "horse", "sheepdog", "cat", "duck", "goat", "donkey", "rabbit", "alpaca"].map(id => "preset:farm-" + id)],
        ["farmers", ["bea", "otis", "june", "kit", "dev", "rosa", "max", "malik", "hana", "samir", "lou", "amina", "tala", "luis", "mei", "arun"].map(id => "preset:farm-" + id)],
        ["harvest", ["corn", "pumpkin", "apple", "carrot"].map(id => "preset:farm-" + id)],
        ["buildings", ["barn", "silo", "windmill", "farmhouse"].map(id => "preset:farm-" + id)],
        ["machines", ["tractor", "harvester", "pickup", "loader"].map(id => "preset:farm-" + id)],
    ]);
    assert.deepEqual(groups[0]?.presets[0], { label: "Cow", reference: "preset:farm-cow", url: "/profile-avatars/farm-cow.png" });
});
