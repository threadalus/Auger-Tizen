import assert from "node:assert/strict";
import { test } from "node:test";
import { connected, signIn, type Harness } from "./support/harness.ts";
import { ProfileManagement } from "../../src/session/profileManagement.ts";
import { ProfileDraft } from "../../src/session/profileDraft.ts";
import { ApiError } from "../../src/api/errors.ts";
import { problem } from "./support/fakeSilo.ts";
import { settle } from "./support/clock.ts";

const activeId = (h: Harness): string | undefined => h.core.session.activeProfile?.id;

test("a new Child draft turns untouched Requests off and restores it when Child is turned off", () => {
    const draft = new ProfileDraft();
    draft.isChild = true;
    assert.equal(draft.access.requests, false);
    draft.isChild = false;
    assert.equal(draft.access.requests, true);
});

test("a new Child draft preserves a manually changed Requests value across the Child toggle", () => {
    const draft = new ProfileDraft();
    draft.setRequestsAllowed(false);
    draft.isChild = true;
    draft.isChild = false;
    assert.equal(draft.access.requests, false);
});

test("a new Child draft preserves an explicit return to the default Requests value", () => {
    const draft = new ProfileDraft();
    draft.setRequestsAllowed(false);
    draft.setRequestsAllowed(true);
    draft.isChild = true;
    assert.equal(draft.access.requests, true);
});

test("a new Child draft restricts libraries and remembers Child access choices", () => {
    const draft = new ProfileDraft();
    draft.isChild = true;
    assert.equal(draft.access.rating, "PG");
    assert.equal(draft.access.restricted, true);
    draft.access.rating = "G";
    draft.access.allowed.add("movies");

    draft.isChild = false;
    assert.equal(draft.access.restricted, false);
    assert.deepEqual([...draft.access.allowed], []);

    draft.isChild = true;
    assert.equal(draft.access.rating, "G");
    assert.equal(draft.access.restricted, true);
    assert.deepEqual([...draft.access.allowed], ["movies"]);
    draft.access.restricted = false;

    draft.isChild = false;
    draft.isChild = true;
    assert.equal(draft.access.restricted, false);
    assert.deepEqual([...draft.access.allowed], ["movies"]);
});

test("an edited adult draft preserves an explicitly restored Requests value when switching to Child", async () => {
    const { h, profiles, kid } = await household();
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    h.fake.profiles.items = [items[0], { ...items[1], is_child: false }];
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    const signal = new AbortController().signal;
    const draft = await management.openEditor(kid.id, signal);
    draft.setRequestsAllowed(false);
    draft.setRequestsAllowed(true);
    draft.isChild = true;
    assert.equal(draft.access.requests, true);
});

async function household() {
    const h = await connected();
    await signIn(h);
    const profiles = await h.core.profiles.list();
    const primary = profiles.find(profile => profile.isPrimary);
    const kid = profiles.find(profile => profile.id === "p-kid");
    assert.ok(primary && kid);
    return { h, profiles, primary, kid };
}

test("management borrows primary authority and releases only its own generation", async () => {
    const { h, profiles, primary, kid } = await household();
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    assert.equal(activeId(h), primary.id);
    h.core.profiles.select({ ...kid, hasPin: false });
    management.close();
    assert.equal(activeId(h), kid.id);
});

test("management clears borrowed primary but preserves an already acting primary", async () => {
    const { h, profiles, primary } = await household();
    const borrowed = new ProfileManagement(h.core);
    assert.equal(borrowed.begin(profiles), "ready");
    borrowed.close();
    assert.equal(activeId(h), undefined);
    h.core.profiles.select(primary);
    const existing = new ProfileManagement(h.core);
    assert.equal(existing.begin(profiles), "ready");
    existing.close();
    assert.equal(activeId(h), primary.id);
});

test("management cleanup cannot clear a successor selecting the same primary", async () => {
    const { h, profiles, primary } = await household();
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    h.core.profiles.clear();
    h.core.profiles.select(primary);
    const successor = h.core.session.authorityGeneration;
    management.close();
    assert.equal(h.core.session.authorityGeneration, successor);
    assert.equal(activeId(h), primary.id);
});

test("an empty household can bootstrap and a nonempty household needs primary", async () => {
    const { h, kid } = await household();
    const empty = new ProfileManagement(h.core);
    assert.equal(empty.begin([]), "ready");
    empty.close();
    assert.equal(new ProfileManagement(h.core).begin([kid]), "primary_missing");
    assert.equal(activeId(h), undefined);
});

test("management PIN continuation uses the existing verification and clears its borrowed context", async () => {
    const { h, kid } = await household();
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin([{ ...kid, isPrimary: true }]), "pin_required");
    const signal = new AbortController().signal;
    assert.equal((await management.verifyPin("0000", signal)).status, "wrong_pin");
    assert.equal(activeId(h), undefined);
    assert.equal((await management.verifyPin("2468", signal)).status, "verified");
    assert.equal(activeId(h), kid.id);
    management.close();
    assert.equal(activeId(h), undefined);
});

test("a successor during management PIN verification keeps its authority", async () => {
    const { h, primary, kid } = await household();
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin([{ ...kid, isPrimary: true }]), "pin_required");
    const pending = management.verifyPin("2468", new AbortController().signal);
    h.core.profiles.select(primary);
    const generation = h.core.session.authorityGeneration;
    assert.notEqual((await pending).status, "verified");
    management.close();
    assert.equal(h.core.session.authorityGeneration, generation);
    assert.equal(activeId(h), primary.id);
});

test("a synchronous successor during primary selection is never borrowed or cleared", async () => {
    const { h, profiles, primary } = await household();
    let replace = true;
    const stop = h.core.session.onAuthorityChange(change => {
        if (change.reason !== "profile_selected" || !replace) return;
        replace = false;
        h.core.profiles.clear();
        h.core.profiles.select(primary);
    });
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ended");
    const successor = h.core.session.authorityGeneration;
    management.close();
    assert.equal(h.core.session.authorityGeneration, successor);
    assert.equal(activeId(h), primary.id);
    stop();
});

test("creation uses the borrowed profile and closing prevents another submission", async () => {
    const { h, profiles, primary } = await household();
    h.fake.catalog = { route: (method, path, profile) => {
        if (method !== "POST" || path !== "/profiles") return undefined;
        assert.equal(profile, primary.id);
        return { status: 201, body: { id: "guest", name: "Guest", has_pin: false, is_primary: false, is_child: false } };
    } };
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    const created = await management.create({ name: "Guest" }, new AbortController().signal);
    assert.equal(created.id, "guest");
    const requests = () => h.fake.requests.filter(request => request.method === "POST" && request.path === "/profiles");
    assert.equal(requests().length, 1);
    management.close();
    await assert.rejects(() => management.create({ name: "Another" }, new AbortController().signal), /context changed/);
    assert.equal(requests().length, 1);
});

// AddProfileFromMenu (silo-apple 5780c84 `Screens/Profiles/AddProfileFromMenu.swift:32-47, 70-83`): the form waits for
// the primary's PIN whenever the fresh list says it has one, also when the primary is already open, and the open
// profile stays open while the proof is renewed.
test("an open primary whose fresh list shows a PIN asks for it before management, and stays open", async () => {
    const { h, kid } = await household();
    // Opened before its PIN was set: no proof.
    h.core.profiles.select({ ...kid, hasPin: false });
    assert.equal(activeId(h), kid.id);
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin([{ ...kid, isPrimary: true }]), "pin_required");
    assert.equal(activeId(h), kid.id, "the open profile stays open while the PIN is asked for");
    await assert.rejects(management.create({ name: "Guest" }, new AbortController().signal), /context changed/);
    const signal = new AbortController().signal;
    assert.equal((await management.verifyPin("0000", signal)).status, "wrong_pin");
    assert.equal(activeId(h), kid.id);
    assert.equal((await management.verifyPin("2468", signal)).status, "verified");
    assert.equal(activeId(h), kid.id);
    management.close();
    assert.equal(activeId(h), kid.id, "closing keeps the profile that was open before management");
});

const targetPath = "/profiles/p-kid";
const writes = (h: Harness) => h.fake.requests.filter(request => ["PATCH", "DELETE"].includes(request.method));

async function editingKid(remember = false) {
    const { h, profiles, kid } = await household();
    const signal = new AbortController().signal;
    if (remember) {
        assert.equal((await h.core.profiles.verifyPin(kid.id, "2468", signal)).status, "verified");
        await h.core.profileLaunch.setRemember(true, signal, kid);
        h.core.profiles.clear();
    }
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    const draft = await management.openEditor(kid.id, signal);
    return { h, management, draft, signal };
}

test("editing requires fresh Primary Authority and both writes carry the verified Primary PIN proof", async () => {
    const { h, primary, kid } = await household();
    h.fake.changePin(primary.id, "1357");
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    h.fake.profiles.items = [{ ...items[0], has_pin: true }, items[1]];
    const signal = new AbortController().signal;
    for (const method of ["PATCH", "DELETE"]) {
        const management = new ProfileManagement(h.core);
        assert.equal(management.begin(await h.core.profiles.list()), "pin_required");
        await assert.rejects(management.openEditor(kid.id, signal));
        assert.equal((await management.verifyPin("0000", signal)).status, "wrong_pin");
        await assert.rejects(management.openEditor(kid.id, signal));
        assert.equal((await management.verifyPin("1357", signal)).status, "verified");
        const token = h.core.session.activeProfile?.token;
        assert.ok(token);
        const draft = await management.openEditor(kid.id, signal);
        assert.equal(h.fake.requests.at(-1)?.headers["x-profile-id"], undefined);
        h.fake.script(targetPath, method === "PATCH" ? { status: 200, body: { ...items[1], name: "Sam" } } : { status: 204 });
        if (method === "PATCH") {
            draft.name = "  Sam  ";
            assert.equal(await management.save(signal), "saved");
        } else assert.equal(await management.delete(signal), "saved");
        const request = writes(h).at(-1);
        assert.equal(request?.method, method);
        assert.equal(request?.path, targetPath);
        assert.equal(request?.headers["x-profile-id"], primary.id);
        assert.equal(request?.headers["x-profile-token"], token);
        assert.deepEqual(request?.body, method === "PATCH" ? { name: "Sam" } : undefined);
        management.close();
        assert.equal(activeId(h), undefined);
    }
    assert.equal(writes(h).length, 2);
});

test("a missing target, a new Primary PIN or changed Primary prevents editing from a stale tile", async () => {
    for (const changed of ["missing", "pin", "primary"]) {
        const { h, profiles, kid } = await household();
        const management = new ProfileManagement(h.core);
        assert.equal(management.begin(profiles), "ready");
        const items = h.fake.profiles.items;
        assert.ok(Array.isArray(items));
        h.fake.profiles.items = changed === "missing" ? [items[0]] : [
            { ...items[0], has_pin: changed === "pin", is_primary: changed !== "primary" },
            { ...items[1], is_primary: changed === "primary" },
        ];
        const signal = new AbortController().signal;
        await assert.rejects(management.openEditor(kid.id, signal));
        await assert.rejects(management.delete(signal));
        assert.deepEqual(writes(h), []);
    }
});

test("the Primary cannot be deleted and an empty household cannot edit", async () => {
    const { h, profiles, primary } = await household();
    const signal = new AbortController().signal;
    for (const list of [[], profiles]) {
        const management = new ProfileManagement(h.core);
        assert.equal(management.begin(list), "ready");
        if (list.length === 0) await assert.rejects(management.openEditor(primary.id, signal));
        else await management.openEditor(primary.id, signal);
        await assert.rejects(management.delete(signal));
        management.close();
    }
    assert.deepEqual(writes(h), []);
});

test("leaving, cancelling, replacing the same Authority or signing into another Account prevents both writes", async () => {
    for (const change of ["close", "cancel", "replace", "account"]) {
        const { h, management, draft } = await editingKid();
        const controller = new AbortController();
        draft.name = "Stale";
        if (change === "close") management.close();
        if (change === "cancel") controller.abort();
        if (change === "replace") h.core.session.setProfile({ id: "p-owner", token: "replacement" }, "profile_selected");
        if (change === "account") {
            await h.core.session.logout();
            h.fake.nextUser = { id: "2", username: "other" };
            await signIn(h);
            assert.equal(h.core.session.account?.id, "2");
        }
        await assert.rejects(management.save(controller.signal));
        await assert.rejects(management.delete(controller.signal));
        assert.deepEqual(writes(h), []);
    }
});

test("unchanged Save and reversed edits send nothing, and a rename preserves all other settings and saved access", async () => {
    const { h, management, draft, signal } = await editingKid(true);
    assert.equal(await management.save(signal), "unchanged");
    draft.isChild = false;
    draft.isChild = true;
    assert.equal(await management.save(signal), "unchanged");
    assert.deepEqual(writes(h), []);
    draft.name = "  Robin ";
    h.fake.script(targetPath, { status: 200, body: { id: "p-kid", name: "Robin", has_pin: true, is_primary: false, is_child: true } });
    assert.equal(await management.save(signal), "saved");
    assert.deepEqual(writes(h).map(request => request.body), [{ name: "Robin" }]);
    assert.equal(h.core.profileLaunch.rememberedProfileId, "p-kid");
});

test("Save does not normalize an untouched name from the household list", async () => {
    const { h, profiles, kid } = await household();
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    h.fake.profiles.items = [items[0], { ...items[1], name: "  Kid  " }];
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    const signal = new AbortController().signal;
    await management.openEditor(kid.id, signal);
    assert.equal(await management.save(signal), "unchanged");
    assert.deepEqual(writes(h), []);
});

test("explicit clears use null, library identifiers stay opaque and other limits stay unchanged", async () => {
    const { h, profiles, kid } = await household();
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    const initial = { ...items[1], max_advisory_age: 12, require_advisory_age: true, max_content_rating: "PG", library_restrictions_enabled: true, allowed_library_ids: ["only:7"] };
    h.fake.profiles.items = [items[0], initial];
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    const signal = new AbortController().signal;
    const draft = await management.openEditor(kid.id, signal);
    draft.avatar = "";
    draft.removePin = true;
    draft.access.rating = "";
    draft.access.age = null;
    draft.access.quality = "";
    draft.access.allowed.add("only:9");
    h.fake.script(targetPath, { status: 200, body: { ...initial, has_pin: false } });
    assert.equal(await management.save(signal), "saved");
    assert.deepEqual(writes(h).map(request => request.body), [{
        avatar: null, pin: null, max_content_rating: null, max_advisory_age: null, require_advisory_age: false,
        max_playback_quality: null, library_restrictions_enabled: true, allowed_library_ids: ["only:7", "only:9"],
    }]);
});

for (const method of ["PATCH", "DELETE"]) {
    test(`${method} does not replay on auth refresh`, async () => {
        const { h, management, draft, signal } = await editingKid();
        h.fake.expireAccessTokens();
        draft.pin = "9876";
        await assert.rejects(method === "PATCH" ? management.save(signal) : management.delete(signal), /401/);
        assert.deepEqual(writes(h).map(request => request.method), [method]);
        assert.equal(h.fake.paths().filter(path => path === "POST /auth/refresh").length, 1);
    });

    for (const delivery of ["lost", "wrong status", "confirmed"]) {
        test(`${method} ${delivery} clears only the affected saved access and never repeats`, async () => {
            const { h, management, draft, signal } = await editingKid(true);
            assert.equal(h.core.profileLaunch.rememberedProfileId, "p-kid");
            const proof = [...h.keyManager!.items.keys()].find(key => key.startsWith("silo.profile."));
            assert.ok(proof);
            draft.pin = "9876";
            const saved = { id: "p-kid", name: "Kid", has_pin: true, is_primary: false, is_child: true };
            h.fake.script(targetPath, method === "PATCH"
                ? { status: delivery === "wrong status" ? 202 : 200, body: saved }
                : { status: delivery === "wrong status" ? 202 : 204 });
            if (delivery === "lost") h.fake.dropNextAnswer(targetPath);
            const result = method === "PATCH" ? await management.save(signal) : await management.delete(signal);
            assert.equal(result, delivery === "confirmed" ? "saved" : "unconfirmed");
            assert.deepEqual(writes(h).map(request => request.method), [method]);
            assert.equal(h.core.profileLaunch.rememberedProfileId, undefined);
            assert.equal(await h.core.profileLaunch.restoreOffline(signal), undefined);
            assert.equal(h.keyManager!.items.has(proof), false);
        });
    }
}

for (const method of ["PATCH", "DELETE"]) {
    for (const code of [403, 409, 422]) {
        test(`${method} refused with ${code} keeps the draft and saved access, and a new press sends it again`, async () => {
            const { h, management, draft, signal } = await editingKid(true);
            draft.pin = "9876";
            const write = () => method === "PATCH" ? management.save(signal) : management.delete(signal);
            h.fake.script(targetPath, problem(code, "refused", "private server detail"));
            await assert.rejects(write(), error => error instanceof ApiError && error.status === code);
            assert.equal(h.core.profileLaunch.rememberedProfileId, "p-kid");
            assert.equal(writes(h).length, 1);
            h.fake.script(targetPath, method === "PATCH"
                ? { status: 200, body: { id: "p-kid", name: "Kid", has_pin: true, is_primary: false, is_child: true } } : { status: 204 });
            assert.equal(await write(), "saved");
            assert.deepEqual(writes(h).map(request => request.body), Array(2).fill(method === "PATCH" ? { pin: "9876" } : undefined));
        });
    }

    test(`${method} answered 408 may have been applied, so it clears the saved access`, async () => {
        const { h, management, draft, signal } = await editingKid(true);
        draft.pin = "9876";
        h.fake.script(targetPath, problem(408, "timeout", "timeout"));
        assert.equal(await (method === "PATCH" ? management.save(signal) : management.delete(signal)), "unconfirmed");
        assert.equal(h.core.profileLaunch.rememberedProfileId, undefined);
        assert.equal(writes(h).length, 1);
    });

    test(`${method} cancelled after it was sent may have been applied, so it clears the saved access`, async () => {
        const { h, management, draft } = await editingKid(true);
        draft.pin = "9876";
        const leaving = new AbortController();
        const held = h.fake.hold(targetPath);
        const write = method === "PATCH" ? management.save(leaving.signal) : management.delete(leaving.signal);
        await settle();
        assert.equal(writes(h).length, 1, "the server has the request");
        leaving.abort();
        assert.equal(await write, "unconfirmed");
        held.release();
        assert.equal(h.core.profileLaunch.rememberedProfileId, undefined);
    });
}

test("turning library restrictions off clears the list instead of leaving the Profile restricted", async () => {
    const { h, management, draft, signal } = await editingKid();
    draft.access.restricted = true;
    draft.access.allowed = new Set(["7"]);
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    h.fake.script(targetPath, { status: 200, body: { ...items[1] } });
    await management.save(signal);
    h.fake.profiles = { items: [items[0], { ...items[1], library_restrictions_enabled: true, allowed_library_ids: ["7"] }] };
    const next = await management.openEditor("p-kid", signal);
    assert.equal(next.access.restricted, true);
    next.access.restricted = false;
    h.fake.script(targetPath, { status: 200, body: { ...items[1] } });
    assert.equal(await management.save(signal), "saved");
    assert.deepEqual(writes(h).at(-1)?.body, { library_restrictions_enabled: false, allowed_library_ids: [] });
});

test("a PATCH reply for another profile is unconfirmed and an unrelated remembered Profile survives", async () => {
    const { h, management, draft, signal } = await editingKid();
    await h.core.profileLaunch.setRemember(true);
    draft.pin = "1357";
    h.fake.script(targetPath, { status: 200, body: { id: "p-owner", name: "Laura", has_pin: false, is_primary: true, is_child: false } });
    assert.equal(await management.save(signal), "unconfirmed");
    assert.equal(h.core.profileLaunch.rememberedProfileId, "p-owner");
    assert.equal(writes(h).length, 1);
});

test("an older household omits unsupported fields and switching to Child sets safe defaults", async () => {
    const { h, profiles, kid } = await household();
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    const older = { ...items[1], is_child: false, max_content_rating: "" };
    h.fake.profiles = { items: [items[0], older] };
    const signal = new AbortController().signal;
    const draft = await management.openEditor(kid.id, signal);
    draft.isChild = true;
    draft.access.age = 9;
    draft.access.requireAge = true;
    draft.access.requests = false;
    h.fake.script(targetPath, { status: 200, body: { ...older, is_child: true } });
    assert.equal(await management.save(signal), "saved");
    assert.deepEqual(writes(h)[0]?.body, { is_child: true, max_content_rating: "PG", library_restrictions_enabled: true, allowed_library_ids: ["3"] });
});

test("a lost change to an already open Primary PIN ends its active proof", async () => {
    const { h, primary } = await household();
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    h.fake.profiles.items = [{ ...items[0], has_pin: true }, items[1]];
    h.fake.changePin(primary.id, "1357");
    h.core.profiles.select(primary);
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(await h.core.profiles.list()), "pin_required");
    const signal = new AbortController().signal;
    assert.equal((await management.verifyPin("1357", signal)).status, "verified");
    const draft = await management.openEditor(primary.id, signal);
    draft.pin = "1234";
    h.fake.dropNextAnswer("/profiles/p-owner");
    assert.equal(await management.save(signal), "unconfirmed");
    assert.equal(activeId(h), undefined);
    assert.equal(writes(h).length, 1);
});

test("switching back from the Child preset restores unsaved access choices without leaking library edits", async () => {
    const { h, profiles, kid } = await household();
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    const adult = { ...items[1], is_child: false, library_restrictions_enabled: true, allowed_library_ids: ["adult"] };
    h.fake.profiles.items = [items[0], adult];
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    const signal = new AbortController().signal;
    const draft = await management.openEditor(kid.id, signal);
    draft.isChild = true;
    draft.access.allowed.delete("adult");
    draft.access.allowed.add("kid");
    draft.isChild = false;
    assert.equal(await management.save(signal), "unchanged");
    assert.deepEqual(writes(h), []);
});

test("turning Child off does not silently drop existing rating, request or library limits", async () => {
    const { h, profiles, kid } = await household();
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    const limited = { ...items[1], max_content_rating: "PG", library_restrictions_enabled: true, requests_allowed: false };
    h.fake.profiles.items = [items[0], limited];
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    const signal = new AbortController().signal;
    const draft = await management.openEditor(kid.id, signal);
    draft.isChild = false;
    h.fake.script(targetPath, { status: 200, body: { ...limited, is_child: false } });
    assert.equal(await management.save(signal), "saved");
    assert.deepEqual(writes(h)[0]?.body, { is_child: false });
});

const allowanceCheck = "/capabilities/title-allowances";
const advertised = { status: 200, body: { state: "available", allowed: true, server_collections: false, revision: "1" } };
const titlePage = "/profiles/p-kid/allowed-titles?limit=50";
const removeTitle = "/profiles/p-kid/allowed-titles/movie%3Aa";

async function limitedEditor() {
    const { h, profiles, primary } = await household();
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    h.fake.profiles.items = [items[0], { ...items[1], max_advisory_age: 0, is_child: false }];
    h.core.profiles.select(primary);
    const management = new ProfileManagement(h.core);
    assert.equal(management.begin(profiles), "ready");
    const signal = new AbortController().signal;
    const draft = await management.openEditor("p-kid", signal);
    h.fake.script(allowanceCheck, advertised);
    assert.equal(await management.checkTitleAllowances(signal), true);
    return { h, management, draft, signal, primary };
}

test("Allowed titles requires the verified Primary, saved maturity limits and a successful support check", async () => {
    const { h, primary } = await household();
    const items = h.fake.profiles.items;
    assert.ok(Array.isArray(items));
    const id = "p/kid?1";
    h.fake.changePin(primary.id, "1357");
    h.fake.profiles.items = [{ ...items[0], has_pin: true, max_content_rating: "PG" }, { ...items[1], id, max_content_rating: "PG" }];
    const management = new ProfileManagement(h.core);
    const signal = new AbortController().signal;
    const read = () => management.allowedTitles(undefined, signal);
    const remove = () => management.removeAllowedTitle("movie:a/b?c", signal);
    assert.equal(management.begin(await h.core.profiles.list()), "pin_required");
    assert.equal((await management.verifyPin("0000", signal)).status, "wrong_pin");
    await assert.rejects(read());
    await assert.rejects(remove());
    assert.equal((await management.verifyPin("1357", signal)).status, "verified");
    const token = h.core.session.activeProfile?.token;
    assert.ok(token);
    await management.openEditor(primary.id, signal);
    assert.equal(await management.checkTitleAllowances(signal), false);
    await assert.rejects(read());
    const draft = await management.openEditor(id, signal);
    draft.access.rating = "";
    await assert.rejects(read());
    await assert.rejects(remove());
    const path = "/profiles/p%2Fkid%3F1/allowed-titles";
    h.fake.script(allowanceCheck, advertised);
    assert.equal(await management.checkTitleAllowances(signal), true);
    const page = path + "?limit=50&cursor=next%2F%2B%3D";
    h.fake.script(page, { status: 200, body: { items: [{ content_id: "movie:a/b?c", title: "Heat", type: "movie", year: 1995 }],
        page: { has_more: true, next_cursor: "opaque" } } });
    const result = await management.allowedTitles("next/+=", signal);
    assert.deepEqual(result.items.map(({ id, title, year }) => [id, title, year]), [["movie:a/b?c", "Heat", 1995]]);
    assert.equal(result.nextCursor, "opaque");
    h.fake.script(path + "/movie%3Aa%2Fb%3Fc", { status: 204 });
    assert.equal(await remove(), "removed");
    assert.deepEqual(draft.patch(), { max_content_rating: null });
    const requests = h.fake.requests.filter(r => r.path.includes("allowed-titles") || r.path === allowanceCheck);
    assert.deepEqual(requests.map(r => [r.method, r.path, r.body]), [
        ["GET", allowanceCheck, undefined], ["GET", page, undefined], ["DELETE", path + "/movie%3Aa%2Fb%3Fc", undefined],
    ]);
    for (const r of requests) {
        assert.equal(r.headers["x-profile-id"], primary.id);
        assert.equal(r.headers["x-profile-token"], token);
    }
});

test("Allowed titles ignores unsaved limits, quality, Child and Library restrictions", async () => {
    const { management, h, draft, signal } = await editingKid();
    draft.access.rating = "PG";
    draft.access.age = 8;
    draft.access.restricted = true;
    assert.equal(await management.checkTitleAllowances(signal), false);
    await assert.rejects(management.allowedTitles(undefined, signal));
    await assert.rejects(management.removeAllowedTitle("movie:a", signal));
    assert.deepEqual(h.fake.paths().filter(path => /allowance|allowed-titles/.test(path)), []);
});

test("Allowed titles rejects broken pages and never replays a removal after refresh or an ambiguous answer", async () => {
    const { h, management, signal } = await limitedEditor();
    h.fake.script(titlePage, { status: 200, body: { items: [], page: { has_more: true } } });
    await assert.rejects(management.allowedTitles(undefined, signal), ApiError);
    h.fake.expireAccessTokens();
    await assert.rejects(management.removeAllowedTitle("movie:a", signal), /401/);
    assert.equal(h.fake.paths().filter(path => path === "POST /auth/refresh").length, 1);
    assert.deepEqual(h.fake.paths().filter(path => path.includes("allowed-titles")), ["GET " + titlePage, "DELETE " + removeTitle]);
    for (const reply of [{ status: 200 }, { status: 408 }, { status: 503 }]) {
        const next = await limitedEditor();
        next.h.fake.script(removeTitle, reply);
        assert.equal(await next.management.removeAllowedTitle("movie:a", next.signal), "unconfirmed");
        assert.deepEqual(next.h.fake.paths().filter(path => path.startsWith("DELETE ")), ["DELETE " + removeTitle]);
    }
});

for (const exit of ["close", "replace", "late"]) {
    test(`Allowed titles cancels reads and removals on ${exit} and cannot borrow a successor's Authority`, async () => {
        for (const path of [titlePage, removeTitle]) {
            const { h, management, signal, primary } = await limitedEditor();
            const hold = h.fake.hold(path, exit === "late");
            h.fake.script(path, path === titlePage ? { status: 200, body: { items: [], page: { has_more: false } } } : { status: 204 });
            const result = path === titlePage ? management.allowedTitles(undefined, signal) : management.removeAllowedTitle("movie:a", signal);
            const failed = assert.rejects(result);
            await settle();
            assert.equal(h.fake.heldReplies, 1);
            if (exit === "replace") {
                h.core.profiles.clear();
                h.core.profiles.select(primary);
            } else management.close();
            await settle();
            assert.equal(h.fake.heldReplies, exit === "late" ? 1 : 0);
            hold.release();
            await failed;
            assert.equal(activeId(h), primary.id);
            await assert.rejects(management.allowedTitles(undefined, signal));
            await assert.rejects(management.removeAllowedTitle("movie:a", signal));
            assert.deepEqual(h.fake.paths().filter(p => p.includes("allowed-titles")), [(path === titlePage ? "GET " : "DELETE ") + path]);
        }
    });
}

test("Allowed titles rejects empty and relative path components without sending a removal", async () => {
    const { h, management, signal } = await limitedEditor();
    for (const id of ["", ".", ".."]) await assert.rejects(management.removeAllowedTitle(id, signal));
    assert.deepEqual(h.fake.paths().filter(path => path.startsWith("DELETE ")), []);
});
