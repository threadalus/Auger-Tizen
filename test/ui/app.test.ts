import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after } from "node:test";
import type { Browser } from "playwright";
import { FakeAudiobooks } from "../native/support/fakeAudiobooks.ts";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { SEEK_BACK_KEY, SEEK_FORWARD_KEY, type SettingsKey, TITLE_ART_KEY } from "../../src/contracts/v2/settings.ts";
import { DIAGNOSTICS_RELAY_URL } from "../../src/diagnostics.ts";
import { translate } from "../../src/i18n/translate.ts";
import { registerSourceCatalogs } from "../native/support/catalogs.ts";
import { addAlex } from "./support/accounts.ts";
import { pressPin } from "./support/pin.ts";
import { selectLibraryMode } from "./support/library.ts";
import { leavePlayer } from "./support/leavePlayer.ts";
import { afterPaint, detailReads, homeDetailsRead, jumpUntil, suiteBrowser, openTv, pauseTvClock, readLive, trackReplyBodies, type Tv } from "./support/tv.ts";
import { partitionTests } from "./support/uiShards.ts";

const test = partitionTests(import.meta.filename);

registerSourceCatalogs();

const browser = suiteBrowser();
after(async () => { await browser.close(); });
const CAP = 0.9685;
const capped = (points: number): string => `${Math.round(points * CAP * 10000) / 10000}px`;

function appTest(name: string, body: (tv: Tv, playback: FakePlayback, catalog: FakeCatalog) => Promise<void>, production = false, sessionOnly = false): void {
    test(name, async () => {
        const tv = await openTv(browser, { app: "application", production, sessionOnly });
        const catalog = new FakeCatalog();
        catalog.fileIds.set("movie:m0001", "42");
        catalog.fileIds.set("movie:k1", "42");
        tv.fake.catalog = catalog;
        const playback = new FakePlayback(tv.fake);
        playback.items.set("movie:m0001", ["42"]);
        playback.items.set("movie:k1", ["42"]);
        try {
            await body(tv, playback, catalog);
            assert.deepEqual(tv.console, []);
        } finally {
            await tv.page.context().close();
        }
    });
}

async function signIn(tv: Tv, remember = false): Promise<void> {
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    await approveSignIn(tv, code);
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator(remember ? '[data-focus="remember"]' : '[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    await homeDetailsRead(tv);
}

appTest("Performance Mode survives a cold start and turning it off restores default Home", async tv => {
    await signIn(tv, true);
    for (const on of [true, false]) {
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="settings"]').click();
        const row = tv.page.getByRole("switch", { name: "Performance Mode", exact: true });
        assert.equal(await row.getAttribute("aria-checked"), String(!on));
        await row.click();
        await tv.page.evaluate(() => {
            window.appHarness.destroy();
            document.documentElement.removeAttribute("data-performance-mode");
            window.appHarness.mount();
        });
        await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
        assert.equal(await tv.page.evaluate(() => document.documentElement.hasAttribute("data-performance-mode")), on);
        assert.equal(await tv.page.locator(".skyline-wash").isVisible(), !on);
    }
});

appTest("unvisited offline For You uses Apple's centred error", async tv => {
    await signIn(tv);
    tv.offline = true;
    await tv.page.locator('[data-focus="for_you"]').click();
    await tv.jump(35000);
    await tv.page.locator('[data-view="for_you"] .details-failure').waitFor();
    await tv.page.getByRole("button", { name: "Try Again", exact: true }).waitFor();
});

appTest("the shipped app shows no audiobooks, even with Show Audiobooks stored on for the profile (#1079)", async tv => {
    tv.fake.catalog = new FakeAudiobooks();
    await signIn(tv);
    // The stored choice is keyed by the same server, account and profile as the Home snapshot.
    await tv.eventually(() => tv.page.evaluate(() => localStorage.getItem("silo.browseSnapshots.v1") !== null), "Home snapshot");
    await tv.page.evaluate(() => {
        const scope = (JSON.parse(localStorage.getItem("silo.browseSnapshots.v1") ?? "{}") as { scope: string }).scope;
        localStorage.setItem(`silo.nav.showAudiobooks:${scope}`, "true");
    });
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator('[data-view="home"], [data-screen="remember-profile"]').first().waitFor();
    if (await tv.screen() === "remember-profile") await tv.page.locator('[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    assert.ok(await tv.page.evaluate(() => Object.entries(localStorage).some(([key, value]) => key.startsWith("silo.nav.showAudiobooks:") && value === "true")));
    assert.equal(await tv.page.locator('.skyline-roots [data-focus="audiobooks"]').count(), 0, "no Audiobooks tab");
    assert.equal(await tv.page.locator('.browse [data-focus^="audiobook:"]').count(), 0, "no audiobook card on Home");
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.page.locator('[data-focus="remember-profile"]').waitFor();
    assert.equal(await tv.page.locator('[data-focus="show-audiobooks"]').count(), 0, "no Show Audiobooks switch");
    await tv.page.locator('[data-focus="appearance"]').click();
    assert.equal(await tv.page.locator('[data-focus="customize-rows:14"]').count(), 0, "no audiobook library rows");
}, true);

appTest("cold saved session rejected by the server returns to sign-in", async tv => {
    await signIn(tv, true);
    tv.fake.revokeAllSessions();
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.jump(35000);
    await tv.page.locator('[data-screen="code"], [data-screen="expired"]').waitFor();
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0);
});

appTest("cold saved profile paints cached Home before discovery answers", async tv => {
    await signIn(tv, true);
    const hold = tv.fake.hold("/system/info");
    const codes = tv.fake.devices.size;
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor({ timeout: 5000 });
    assert.equal(tv.fake.devices.size, codes);
    hold.release();
});

appTest("cold reconciliation refreshes remembered profile artwork without remounting Home", async tv => {
    await signIn(tv, true);
    const hold = tv.fake.hold("/system/info");
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor({ timeout: 5000 });
    assert.equal(await tv.page.locator('[data-focus="profiles"] img').count(), 0, "offline handoff has no avatar URL yet");
    hold.release();
    await tv.eventually(async () => await tv.page.locator('[data-focus="profiles"] img').count() === 1, "reconcile paints the server avatar");
    assert.equal(await tv.page.locator('[data-view="home"] .browse-card').count() > 0, true, "Home stays painted");
    const source = await tv.page.locator('[data-focus="profiles"] img').getAttribute("src") ?? "";
    assert.match(source, /\/profile-avatars\/farm-cow\.png/);
});

for (const offline of [false, true]) {
    for (const [previous, next] of [[undefined, 1], [1, 5], [1, undefined]] as const) {
        appTest(`${offline ? "offline-then-online" : "remembered-profile cold start"} reconciliation refreshes profile limit ${previous} to ${next}`, async tv => {
            if (previous === undefined) delete tv.fake.profiles.max_profiles;
            else tv.fake.profiles.max_profiles = previous;
            await signIn(tv, true);
            const owner = profileItems(tv).find(item => item.id === "p-owner");
            assert.ok(owner);
            tv.fake.profiles = { ...tv.fake.profiles, items: [owner] };
            if (next === undefined) delete tv.fake.profiles.max_profiles;
            else tv.fake.profiles.max_profiles = next;
            const hold = tv.fake.hold("/profiles");
            const reads = tv.fake.requests.filter(request => request.path === "/profiles").length;
            tv.offline = offline;
            await tv.page.evaluate(() => window.appHarness.mount());
            await tv.page.locator('[data-view="home"] .browse-card').first().waitFor({ timeout: 5000 });
            assert.equal(await tv.page.locator('[data-screen="profiles"]').count(), 0, "remembered launch skips the picker");
            if (offline) {
                const blocked = tv.blocked;
                await jumpUntil(tv, 15000, async () => tv.blocked > blocked, "reconciliation tried while offline");
                tv.offline = false;
                await jumpUntil(tv, 15000, async () => tv.fake.requests.filter(request => request.path === "/profiles").length > reads, "reconciliation reads the profile collection");
            }
            await tv.eventually(async () => tv.fake.requests.filter(request => request.path === "/profiles").length > reads, "reconciliation reads the profile collection");
            hold.release();
            await tv.eventually(async () => await tv.page.locator('[data-focus="profiles"] img').count() === 1, "reconciliation applies the fresh profile");
            const account = await tv.page.evaluate(() => {
                const saved = JSON.parse(window.appHarness.storage.getItem("silo.native.accounts.v1")!) as {
                    accounts: { id: string; profileCount: number; maxProfiles?: number }[]; selected: string;
                };
                return saved.accounts.find(row => row.id === saved.selected);
            });
            assert.ok(account);
            assert.equal(account.maxProfiles, next, "reconciliation saves or clears the account limit");
            assert.equal(account.profileCount, 1, "reconciliation saves the fresh count too");
            await tv.page.locator('[data-focus="profiles"]').click();
            assert.equal(await tv.page.getByRole("menuitem", { name: "Add Profile", exact: true }).count(), next === 1 ? 0 : 1);
        });
    }
}

appTest("cold reconciliation removes a deleted profile from Home", async tv => {
    await signIn(tv, true);
    const hold = tv.fake.hold("/system/info");
    tv.fake.profiles = { ...tv.fake.profiles, items: [] };
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor({ timeout: 5000 });
    hold.release();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0);
});

appTest("cold reconciliation removes Home when the deployment changes", async tv => {
    await signIn(tv, true);
    const hold = tv.fake.hold("/system/identity");
    tv.fake.script("/system/identity", { status: 200, body: { server_id: "a9e16029-3344-4104-a222-d06456005128" } });
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor({ timeout: 5000 });
    hold.release();
    await tv.page.locator('[data-screen="expired"], [data-screen="code"]').waitFor();
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0);
});

appTest("cold reconciliation removes Home when the remembered PIN proof is revoked", async tv => {
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    await approveSignIn(tv, code);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await pressPin(tv.page, "2468");
    await tv.page.locator('[data-focus="remember"]').click();
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
    const hold = tv.fake.hold("/system/info");
    tv.fake.changePin("p-kid", "1357");
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor({ timeout: 5000 });
    hold.release();
    await tv.page.locator('[data-screen="pin"]').waitFor();
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0);
});

appTest("offline reconciliation retains the session and checks a removed profile on recovery", async tv => {
    await signIn(tv, true);
    const codes = tv.fake.devices.size;
    tv.offline = true;
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor({ timeout: 5000 });
    await tv.jump(35000);
    assert.equal(await tv.page.locator('[data-view="home"] .browse-card').count() > 0, true);
    assert.equal(tv.fake.devices.size, codes);
    tv.fake.profiles = { ...tv.fake.profiles, items: [] };
    tv.offline = false;
    await tv.jump(50000);
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0);
});

appTest("temporary discovery server errors retain the remembered profile", async tv => {
    await signIn(tv, true);
    // Two consecutive 503s exhaust NativeHttp's safe retry so reconcile must treat the failure as transient.
    tv.fake.script("/system/info", { status: 503, body: {} }, { status: 503, body: {} });
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
    await tv.eventually(async () => tv.fake.paths().filter(path => path === "GET /system/info").length >= 2, "discovery retries exhausted");
    await tv.jump(35000);
    assert.equal(await tv.page.locator('[data-view="home"] .browse-card').count() > 0, true);
    tv.fake.scripted.delete("/system/info");
    await tv.jump(50000);
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
});

appTest("permanent discovery rejection removes Home even after the access token expires", async tv => {
    await signIn(tv, true);
    await tv.jump(3600000);
    const hold = tv.fake.hold("/system/info");
    tv.fake.script("/system/info", { status: 404, body: {} });
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
    hold.release();
    await tv.page.locator('[data-screen="profiles-error"]').waitFor();
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0);
});

appTest("cold offline launch without a remembered profile does not invent a profile", async tv => {
    await signIn(tv);
    tv.offline = true;
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.jump(35000);
    await tv.page.locator('[data-screen="profiles-error"]').waitFor();
    await tv.page.getByText("Something went wrong", { exact: true }).waitFor();
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0);
    assert.equal(await tv.page.locator('[data-focus^="profile:"]').count(), 0);
});

appTest("first-time unreachable address retains the connect error", async tv => {
    tv.offline = true;
    await tv.page.fill("#signin-address", "https://first-time.invalid");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.jump(35000);
    await tv.page.getByText("Could not reach a Silo server at that address.", { exact: true }).waitFor();
    assert.equal(tv.fake.devices.size, 0);
});

for (const cached of [true, false]) appTest(`cold offline saved session opens Home (snapshot ${cached})`, async tv => {
    await signIn(tv, true);
    await tv.page.locator('[data-view="home"]').waitFor();
    if (!cached) await tv.page.evaluate(() => window.appHarness.storage.removeItem("silo.browseSnapshots.v1"));
    const codes = tv.fake.devices.size;
    tv.offline = true;
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.jump(35000);
    if (cached) await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
    else {
        await tv.page.locator('[data-view="home:failed"]').waitFor();
        await tv.page.getByRole("button", { name: "Try Again", exact: true }).waitFor();
        await tv.page.getByRole("button", { name: "Manage Servers", exact: true }).waitFor();
        assert.deepEqual(await tv.page.locator(".details-failure .browse-button").allInnerTexts(), ["Try Again", "Manage Servers"], "Apple ErrorView: Manage Servers leads the secondary buttons");
    }
    assert.equal(tv.fake.devices.size, codes);
    tv.offline = false;
    await tv.jump(50000);
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
});

appTest("cold start whose first Home read fails keeps snapshot artwork out of public storage", async tv => {
    await signIn(tv, true);
    const posters = '[data-view="home"] .browse-card img[src*="/art/"]';
    await tv.page.locator(posters).first().waitFor();
    await tv.eventually(async () => (await tv.page.evaluate(() => window.appHarness.keyManager.items.has("silo.browseArtwork.v1"))), "artwork saved");
    const [snapshot, artwork] = await tv.page.evaluate(() => [window.appHarness.storage.getItem("silo.browseSnapshots.v1") ?? "", window.appHarness.keyManager.items.get("silo.browseArtwork.v1") ?? ""] as const);
    assert.match(snapshot, /Recently Added/);
    assert.doesNotMatch(snapshot, /_url|\/art\/|https?:|token/);
    assert.match(artwork, /\/art\//);
    assert.doesNotMatch(artwork, /Recently Added|token|"title"/);
    const homeReads = (): string[] => tv.fake.requests.filter(r => r.path.startsWith("/home/sections")).map(r => r.path);
    const failing = new Set(homeReads());
    for (const path of failing) tv.fake.script(path, ...Array.from({ length: 5 }, () => problem(500, "internal", "Internal error")));
    const before = homeReads().length;
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.eventually(async () => homeReads().length > before, "first Home read");
    await tv.page.locator(posters).first().waitFor();
    assert.ok(homeReads().slice(before).every(path => failing.has(path)), "every Home read after the cold start answered 500");
});

/** `landing` is where the sign-in ends; a test that expects it not to be the picker widens it. */
async function approveSignIn(tv: Tv, code: string, landing = '[data-screen="profiles"]'): Promise<void> {
    tv.fake.approve(code);
    await tv.jump(5000);
    // The poll and vault callbacks must finish before advancing the approval pause.
    await tv.page.locator(`[data-screen="approved"], [data-screen="notice"], ${landing}`).first().waitFor();
    if (await tv.screen() === "approved") await tv.jump(1000);
    await tv.page.locator(`[data-screen="notice"], ${landing}`).first().waitFor();
    if (await tv.screen() === "notice") await tv.page.getByRole("button", { name: "Continue", exact: true }).click();
    await tv.page.locator(landing).first().waitFor();
}

appTest("pending account removal blocks Cancel and Back until it settles", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => {
        const storage = window.appHarness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!);
        saved.accounts.push({ ...saved.accounts[0], id: "inactive", accountId: "inactive", username: "Inactive" });
        storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
    });
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.page.locator('[data-focus="accountServer"]').click();
    await tv.page.getByRole("button", { name: "Accounts", exact: true }).click();
    await tv.page.locator('[data-focus="inactive"]').click();
    const hold = tv.fake.hold("/system/info");
    await tv.page.locator('[data-focus="confirm"]').click();
    assert.equal(await tv.page.locator('[data-focus="cancel"]').isDisabled(), true);
    await tv.remote(10009);
    assert.equal(await tv.page.locator('[data-view="accounts-confirm"]').count(), 1);
    hold.release();
    await tv.page.locator('[data-view="accounts-settings"]').waitFor();
});

appTest("session expiry releases Change Account and signs in with the username", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => window.appHarness.storage.setItem("silo.native.serverBranding.v1", JSON.stringify({ "https://silo.example.test": { serverName: "Living room library" } })));
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    hold.release();
    await tv.page.locator('[data-screen="code"]').waitFor({ timeout: 5000 });
    await tv.page.getByText("You were signed out of Living room library. Sign in again.").waitFor();
    assert.equal(await tv.page.locator('.accounts-screen').count(), 0);
    assert.equal(await tv.page.locator('[data-screen="expired"]').count(), 0);
    assert.equal(await tv.focused(), "password");
    await tv.page.getByRole("button", { name: "Sign in with a password", exact: true }).click();
    assert.equal(await tv.page.locator("#signin-username").inputValue(), "laura");
    assert.equal(await tv.page.getByRole("button", { name: "Change server", exact: true }).count(), 1);
});

appTest("the expiry notice names the server by its fresh branding", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => window.appHarness.storage.setItem("silo.native.serverBranding.v1", JSON.stringify({ "https://silo.example.test": { serverName: "Living room library" } })));
    tv.fake.script("/theme/branding", { status: 200, body: { server_name: "Family Cinema" } });
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    hold.release();
    await tv.page.locator('[data-screen="code"]').waitFor({ timeout: 5000 });
    await tv.page.getByText("You were signed out of Family Cinema. Sign in again.").waitFor();
    assert.equal(await tv.page.getByText("Living room library").count(), 0, "the remembered name is replaced everywhere");
    await tv.page.getByRole("button", { name: "Sign in with a password", exact: true }).click();
    await tv.page.getByText("You were signed out of Family Cinema. Sign in again.").waitFor();
});

appTest("a late branding answer renames the expiry notice already on screen", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => window.appHarness.storage.setItem("silo.native.serverBranding.v1", JSON.stringify({ "https://silo.example.test": { serverName: "Living room library" } })));
    tv.fake.script("/theme/branding", { status: 200, body: { server_name: "Family Cinema" } });
    const branding = tv.fake.hold("/theme/branding");
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    hold.release();
    await tv.page.locator('[data-screen="code"]').waitFor({ timeout: 5000 });
    await tv.page.getByText("You were signed out of Living room library. Sign in again.").waitFor();
    branding.release();
    await tv.page.getByText("You were signed out of Family Cinema. Sign in again.").waitFor({ timeout: 5000 });
});

appTest("the expiry notice does not follow Change server into a new connection", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => window.appHarness.storage.setItem("silo.native.serverBranding.v1", JSON.stringify({ "https://silo.example.test": { serverName: "Living room library" } })));
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    hold.release();
    await tv.page.locator('[data-screen="code"]').waitFor({ timeout: 5000 });
    const notice = tv.page.getByText("You were signed out of Living room library. Sign in again.");
    await notice.waitFor();
    await tv.page.getByRole("button", { name: "Change server", exact: true }).click();
    await tv.page.locator('[data-screen="entry"]').waitFor();
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    assert.equal(await notice.count(), 0, "a connection started after Change server is not an expiry");
});

function profileItems(tv: Tv): Record<string, unknown>[] {
    const items = tv.fake.profiles.items;
    if (!Array.isArray(items)) throw new Error("profiles");
    return items.flatMap(item => typeof item === "object" && item !== null ? [item as Record<string, unknown>] : []);
}

async function chooseAccount(tv: Tv, username: string): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.locator(".account-card").filter({ hasText: username }).click();
}

appTest("choosing another account opens its only PIN-less profile", async tv => {
    await signIn(tv);
    await addAlex(tv);
    const owner = profileItems(tv).find(item => item.id === "p-owner");
    assert.ok(owner);
    tv.fake.profiles = { ...tv.fake.profiles, items: [owner] };
    const home = await tv.page.locator('[data-view="home"]').elementHandle();
    assert.ok(home);
    await chooseAccount(tv, "laura");
    await tv.page.waitForFunction(node => !node.isConnected, home);
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    assert.equal(await tv.page.locator('[data-screen="profiles"]').count(), 0);
    assert.equal(await tv.page.locator('[data-screen="remember-profile"]').count(), 0);
});

appTest("choosing another account still asks for its only profile PIN", async tv => {
    await signIn(tv);
    await addAlex(tv);
    const kid = profileItems(tv).find(item => item.id === "p-kid");
    assert.ok(kid);
    tv.fake.profiles = { ...tv.fake.profiles, items: [kid] };
    await chooseAccount(tv, "laura");
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="profiles"] .profile-avatar').count(), 1);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await tv.page.locator('[data-screen="pin"]').waitFor();
});

appTest("choosing another account shows the picker for two profiles", async tv => {
    await signIn(tv);
    await addAlex(tv);
    await chooseAccount(tv, "laura");
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="profiles"] .profile-avatar').count(), 2);
    assert.equal(await tv.page.locator('[data-screen="pin"]').count(), 0);
});

appTest("Switch Profile still shows one PIN-less profile", async tv => {
    await signIn(tv);
    const owner = profileItems(tv).find(item => item.id === "p-owner");
    assert.ok(owner);
    tv.fake.profiles = { ...tv.fake.profiles, items: [owner] };
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.locator(".profile-avatar").count(), 1);
});

// ProfileMenuRow.row (silo-apple 5780c84 `Components/ProfileMenuRow.swift:22-28`): an account whose cached list holds one
// profile has nothing to switch to, so the menu offers Add Profile, which opens profile creation.
/** Signs in to an account whose only profile is the PIN-less owner, which skips the picker. */
async function signInWithOneProfile(tv: Tv): Promise<Record<string, unknown>[]> {
    const household = profileItems(tv);
    const owner = household.find(item => item.id === "p-owner");
    assert.ok(owner);
    tv.fake.profiles = { ...tv.fake.profiles, items: [owner] };
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    await approveSignIn(tv, [...tv.fake.devices.keys()].pop()!, '[data-view="home"], [data-screen="remember-profile"]');
    if (await tv.screen() === "remember-profile") await tv.page.locator('[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    return household;
}

appTest("an account with one profile offers Add Profile in Switch Profile's place, and it opens profile creation", async tv => {
    delete tv.fake.profiles.max_profiles;
    await signInWithOneProfile(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    assert.deepEqual(await tv.page.locator('.skyline-selector [role="menuitem"]').allTextContents(), ["History", "Settings", "Add Profile", "Change Account", "Sign Out"]);
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.locator('[data-screen="profile-create"]').waitFor();
    assert.equal(await tv.page.locator(".browse").count(), 0, "Browse has left the screen");
});

for (const limit of [0, 1, 2]) {
    appTest(`a single-profile account with limit ${limit} ${limit <= 1 ? "hides" : "offers"} Add Profile`, async tv => {
        tv.fake.profiles = { ...tv.fake.profiles, max_profiles: limit };
        await signInWithOneProfile(tv);
        await tv.page.locator('[data-focus="profiles"]').click();
        assert.deepEqual(await tv.page.locator('.skyline-selector [role="menuitem"]').allTextContents(),
            ["History", "Settings", ...(limit <= 1 ? [] : ["Add Profile"]), "Change Account", "Sign Out"]);
        const account = await tv.page.evaluate(() => {
            const saved = JSON.parse(window.appHarness.storage.getItem("silo.native.accounts.v1")!) as {
                accounts: { id: string; profileCount: number; maxProfiles?: number }[]; selected: string;
            };
            return saved.accounts.find(row => row.id === saved.selected);
        });
        assert.ok(account);
        assert.equal(account.profileCount, 1);
        assert.equal(account.maxProfiles, limit, "the limit is saved on the open account");
    });
}

async function moviesProfileMenu(tv: Tv, mode: "Recommended" | "Browse" = "Recommended"): Promise<void> {
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.locator('[data-view="library:12"] [data-focus="movie:m0001"]').first().waitFor();
    if (mode === "Browse") {
        await selectLibraryMode(tv, mode);
        await tv.page.locator('.catalog-grid [data-focus="movie:m0001"]').waitFor();
    }
    await tv.page.locator('[data-view="library:12"] [data-focus="movie:m0001"]').first().focus();
    await tv.remote(39);
    const focused = await tv.focused();
    assert.ok(focused !== null);
    assert.ok(focused.startsWith("movie:"));
    assert.notEqual(focused, "movie:m0001");
    await tv.page.locator('[data-focus="profiles"]').click();
}

async function returnedToMovies(tv: Tv, focus = "profiles"): Promise<void> {
    assert.equal(await tv.page.locator('.browse:visible').getAttribute("data-view"), "library:12");
    assert.equal(await tv.page.locator('.skyline-roots [aria-current="page"]').getAttribute("data-focus"), "movies");
    assert.equal(await tv.focused(), focus, "Add Profile dismissal restores the page's Apple TV focus target");
    assert.equal(await tv.page.locator('[data-screen="profiles"]').count(), 0);
}

appTest("Back from Switch Profile takes the root exit path and keeps the picker", async tv => {
    await signIn(tv);
    await moviesProfileMenu(tv, "Browse");
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    await tv.remote(10009);
    assert.equal(await tv.focused(), "cancel-exit");
    assert.equal(await tv.page.getByRole("dialog").count(), 1);
    assert.equal(await tv.page.locator(".browse").count(), 0);
    await tv.remote(10009);
    assert.equal(await tv.page.getByRole("dialog").count(), 0);
    assert.equal(await tv.page.locator('[data-screen="profiles"]').count(), 1);
    assert.equal(await tv.focused(), "profile:p-owner");
    await tv.remote(10009);
    await tv.page.locator('[data-focus="exit"]').click();
    assert.equal(await tv.page.evaluate(() => window.appHarness.exits), 1);
});

appTest("late offline reconciliation cannot give Switch Profile a return path", async tv => {
    await signIn(tv, true);
    const connection = tv.fake.hold("/system/info");
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-screen="profiles-loading"]').waitFor();
    const hold = tv.fake.hold("/user/libraries");
    connection.release();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    const reconciled = tv.page.waitForResponse(response => new URL(response.url()).pathname === "/api/v2/user/libraries");
    hold.release();
    await (await reconciled).finished();
    await tv.page.locator('[data-focus="signout"]').click();
    await tv.page.locator('[data-focus="cancel-signout"]').click();
    await tv.remote(10009);
    assert.equal(await tv.focused(), "cancel-exit");
    assert.equal(await tv.page.locator(".browse").count(), 0);
});

appTest("Movies to Add Profile to cancel retains the page and tab with avatar focus", async tv => {
    await signInWithOneProfile(tv);
    await moviesProfileMenu(tv);
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.locator('[data-screen="profile-create"]').waitFor();
    await tv.page.locator('[data-focus="create-header-cancel"]').click();
    await returnedToMovies(tv);
});

appTest("Back from Add Profile's PIN retains Movies with avatar focus", async tv => {
    await signInWithOneProfile(tv);
    await moviesProfileMenu(tv);
    tv.fake.profiles = { ...tv.fake.profiles, items: profileItems(tv).map(item => ({ ...item, has_pin: true })) };
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.locator('[data-screen="pin"]').waitFor();
    const numberKeys = () => tv.page.evaluate(() => window.appHarness.numberKeys);
    assert.equal(await numberKeys(), 1);
    await tv.remote(10009);
    await returnedToMovies(tv);
    assert.equal(await numberKeys(), 0);
});

appTest("cancelling Add Profile after PIN renewal opens usable content under the renewed authority", async tv => {
    await signInWithOneProfile(tv);
    await moviesProfileMenu(tv);
    tv.fake.changePin("p-owner", "1357");
    tv.fake.profiles = { ...tv.fake.profiles, items: profileItems(tv).map(item => ({ ...item, has_pin: true })) };
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.locator('[data-screen="pin"]').waitFor();
    await pressPin(tv.page, "1357");
    await tv.page.locator('[data-screen="profile-create"]').waitFor();
    await tv.remote(10009);
    assert.equal(await tv.page.locator('.browse:visible').count(), 1);
});

appTest("choosing a different profile from Movies starts fresh at Home", async tv => {
    await signIn(tv);
    await moviesProfileMenu(tv);
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await pressPin(tv.page, "2468");
    await tv.page.locator('[data-view="home"]').waitFor();
    assert.equal(await tv.page.locator('[data-view="library:12"]').count(), 0);
    assert.equal(await tv.page.locator('.skyline-roots [aria-current="page"]').getAttribute("data-focus"), "home");
});

appTest("Back from Add Profile retains Movies Browse with Sort focused", async tv => {
    await signInWithOneProfile(tv);
    await moviesProfileMenu(tv, "Browse");
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.locator('[data-screen="profile-create"]').waitFor();
    await tv.remote(10009);
    await returnedToMovies(tv, "sort");
    assert.equal(await tv.page.locator('.browse.library-browse:visible').count(), 1);
    assert.match(await tv.page.locator('[data-focus="sort"]').innerText(), /Sort · Title/);
});

appTest("creating a profile from Movies discards the previous Browse visit", async (tv, _playback, catalog) => {
    await signInWithOneProfile(tv);
    await moviesProfileMenu(tv);
    const route = catalog.route.bind(catalog);
    tv.fake.catalog = { route: (method, path, profileId, body) => {
        if (method !== "POST" || path !== "/profiles") return route(method, path, profileId, body);
        const created = { ...profileItems(tv)[0], id: "p-new", name: "New viewer", is_primary: false };
        tv.fake.profiles = { ...tv.fake.profiles, items: [...profileItems(tv), created] };
        return { status: 201, body: created };
    } };
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.locator('[data-screen="profile-create"]').waitFor();
    await tv.page.fill('#create-profile-name', "New viewer");
    await tv.page.locator('[data-focus="create-submit"]').click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    assert.equal(await tv.page.locator('[data-view="library:12"]').count(), 0);
});

appTest("Back from Settings Switch Profile takes the root exit path", async tv => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.page.locator('[data-focus="settings-profile"]').click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    await tv.remote(10009);
    assert.equal(await tv.focused(), "cancel-exit");
    assert.equal(await tv.page.locator('.settings').count(), 0);
    await tv.remote(10009);
    assert.equal(await tv.page.locator('[data-screen="profiles"]').count(), 1);
});

appTest("Back from Add Profile's form returns to Home with the open profile and avatar focused", async tv => {
    await signInWithOneProfile(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.locator('[data-screen="profile-create"]').waitFor();
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    assert.equal(await tv.page.locator('[data-screen="profiles"]').count(), 0, "the picker does not open");
    assert.equal(await tv.focused(), "profiles");
});

// AddProfileRequest.start (silo-apple 5780c84 `Navigation/AppRouter+Accounts.swift:87-91`): the fresh list decides. A
// profile added elsewhere since the count was cached opens the picker, as Switch Profile does.
appTest("Add Profile opens the picker when the fresh list holds more than one profile", async tv => {
    const household = await signInWithOneProfile(tv);
    tv.fake.profiles = { ...tv.fake.profiles, items: household };
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="profiles"] .profile-avatar').count(), household.length);
    assert.equal(await tv.page.locator('[data-screen="profile-create"]').count(), 0);
});

// `.unavailable` (:78-81, :241-242): the form never opens for a profile that is not the open one.
appTest("Add Profile refuses when the fresh list's only profile is not the open one", async tv => {
    const household = await signInWithOneProfile(tv);
    const kid = household.find(item => item.id === "p-kid");
    assert.ok(kid);
    tv.fake.profiles = { ...tv.fake.profiles, items: [{ ...kid, is_primary: true }] };
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.getByText("Couldn't find the primary profile needed to create another profile.", { exact: true }).waitFor();
    assert.equal(await tv.page.locator('[data-screen="profile-create"], [data-screen="pin"]').count(), 0, "neither the form nor the kid's PIN opens");
});

appTest("an expired session opens Change Account while another account is signed in", async tv => {
    await signIn(tv);
    await addAlex(tv);
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    hold.release();
    await tv.page.locator('[data-view="change-account"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="code"]').count(), 0);
    assert.equal(await tv.page.locator('[data-screen="expired"]').count(), 0);
    assert.equal(await tv.page.locator(".account-badge").filter({ hasText: "SIGN IN AGAIN" }).count(), 1);
});

appTest("an expired session-only account signs in again with its username", async tv => {
    await signIn(tv);
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    hold.release();
    await tv.page.locator('[data-screen="code"]').waitFor({ timeout: 5000 });
    await tv.page.getByRole("button", { name: "Sign in with a password", exact: true }).click();
    assert.equal(await tv.page.locator("#signin-username").inputValue(), "laura");
}, false, true);

appTest("an expired only account signs in again even when its sign-in flag cannot be saved", async tv => {
    await signIn(tv);
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.evaluate(() => { window.appHarness.storage.failSet = true; });
    hold.release();
    await tv.page.locator('[data-screen="code"], [data-view="change-account"]').first().waitFor({ timeout: 5000 });
    assert.equal(await tv.page.locator('[data-view="change-account"]').count(), 0, "the expired account is no other account to choose");
    assert.equal(await tv.page.locator('[data-screen="code"]').count(), 1);
    assert.match(await tv.page.locator("[data-server-headline]").innerText(), /^Sign in to /, "renewing an account keeps Sign in to");
    await tv.page.getByRole("button", { name: "Sign in with a password", exact: true }).click();
    assert.equal(await tv.page.locator("#signin-username").inputValue(), "laura", "the expired account is the one renewed");
});

appTest("an expired account shows Who's watching after sign-in even when its remembered profile cannot be cleared", async tv => {
    await signIn(tv, true);
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.evaluate(() => { window.appHarness.storage.failSet = true; });
    hold.release();
    await tv.page.locator('[data-screen="code"]').waitFor({ timeout: 5000 });
    await approveSignIn(tv, [...tv.fake.devices.keys()].pop()!, '[data-screen="profiles"], [data-view="home"]');
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0, "a remembered profile is not restored after signing in");
    assert.equal(await tv.page.locator('[data-screen="profiles"] .profile-avatar').count(), 2);
});

/** Laura signs in again with the key store refusing it: her row says sign in again, yet her session is live. */
async function guardLaura(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.evaluate(() => { window.appHarness.keyManager.failSave = true; });
    await tv.page.locator('[data-focus="add-account"]').click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    await approveSignIn(tv, [...tv.fake.devices.keys()].pop()!);
    await tv.page.evaluate(() => { window.appHarness.keyManager.failSave = false; });
}

appTest("an expired session opens Change Account while another account is live but not saved", async tv => {
    await signIn(tv);
    await guardLaura(tv);
    tv.fake.nextUser = { id: "2", username: "alex" };
    await tv.page.locator('[data-focus="change-server"]').click();
    await tv.page.locator('[data-focus="add-account"]').click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    await approveSignIn(tv, [...tv.fake.devices.keys()].pop()!);
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator('[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    hold.release();
    await tv.page.locator('[data-screen="code"], [data-view="change-account"]').first().waitFor({ timeout: 5000 });
    assert.equal(await tv.page.locator('[data-view="change-account"]').count(), 1, "laura's live session can still open her profiles");
});

appTest("choosing the open account whose sign-in is not saved shows its picker for one PIN-less profile", async tv => {
    await signIn(tv);
    await guardLaura(tv);
    const owner = profileItems(tv).find(item => item.id === "p-owner");
    assert.ok(owner);
    tv.fake.profiles = { ...tv.fake.profiles, items: [owner] };
    await tv.page.locator('[data-focus="change-server"]').click();
    await tv.page.locator(".account-card").filter({ hasText: "laura" }).click();
    await tv.page.locator('[data-screen="profiles"], [data-view="home"], [data-screen="remember-profile"]').first().waitFor();
    assert.equal(await tv.page.locator('[data-screen="profiles"] .profile-avatar').count(), 1, "the open account is Switch Profile, whose picker stays");
});

appTest("an expired account chosen from Change Account shows its picker even when its remembered profile cannot be cleared", async tv => {
    await signIn(tv, true);
    await addAlex(tv);
    await tv.page.evaluate(() => {
        window.appHarness.destroy();
        const storage = window.appHarness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!) as { accounts: { username: string; needsSignIn: boolean }[] };
        const laura = saved.accounts.find(row => row.username === "laura");
        if (laura === undefined) throw new Error("laura");
        laura.needsSignIn = true;
        storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
        window.appHarness.mount();
    });
    // Alex asks every time, so the launch asks for the account first. Change Account is then opened by hand.
    await tv.page.locator('[data-view="change-account"] .account-card').filter({ hasText: "alex" }).click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    await tv.page.locator('[data-focus="change-server"]').click();
    await tv.page.locator(".account-card").filter({ hasText: "laura" }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    // Signing in clears the remembered choice. A store that refuses the write leaves it standing.
    await tv.page.evaluate(() => { window.appHarness.storage.failSet = true; });
    await approveSignIn(tv, [...tv.fake.devices.keys()].pop()!, '[data-screen="profiles"], [data-view="home"]');
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0, "a remembered profile is not restored after choosing the account");
    assert.equal(await tv.page.locator('[data-screen="profiles"] .profile-avatar').count(), 2);
});

appTest("remote Back on the Change Account root after expiry moves from the account list to the server list", async tv => {
    await signIn(tv);
    await addAlex(tv);
    tv.fake.revokeAllSessions();
    const hold = tv.fake.hold("/auth/refresh");
    await tv.page.locator('[data-focus="movies"]').click();
    hold.release();
    await tv.page.locator('[data-view="change-account"]').waitFor();
    const focusedAccount = await tv.focused();
    assert.ok(focusedAccount !== "add-server" && await tv.page.locator(`.account-card[data-focus="${focusedAccount}"]`).count() === 1, `focus starts on an account card, not ${focusedAccount}`);
    await tv.remote(10009);
    assert.equal(await tv.focused(), "https://silo.example.test", "Back from the account list focuses the selected server");
    assert.equal(await tv.page.locator('[data-view="change-account"]').count(), 1, "the first Back stays on Change Account");
});

appTest("choosing an expired account opens sign-in and Back returns to Change Account", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => {
        const storage = window.appHarness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!) as { accounts: Record<string, unknown>[] };
        const first = saved.accounts[0];
        if (first === undefined) throw new Error("account");
        saved.accounts.push({ ...first, id: "alex", accountId: "2", username: "alex", needsSignIn: true, profileCount: 1 });
        storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
    });
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.locator(".account-card").filter({ hasText: "alex" }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    assert.equal(await tv.page.getByRole("button", { name: "Back to accounts", exact: true }).count(), 1);
    await tv.page.getByRole("button", { name: "Sign in with a password", exact: true }).click();
    assert.equal(await tv.page.locator("#signin-username").inputValue(), "alex");
    await tv.page.getByRole("button", { name: "Back to accounts", exact: true }).click();
    await tv.page.locator('[data-view="change-account"]').waitFor();
});

appTest("a lone expired account's server entry has no Change account button that does nothing", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => {
        window.appHarness.destroy();
        const storage = window.appHarness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!);
        saved.accounts[0].needsSignIn = true;
        storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
        window.appHarness.mount();
    });
    await tv.page.locator('[data-screen="code"]').waitFor();
    await tv.page.getByRole("button", { name: "Change server", exact: true }).click();
    await tv.page.locator('[data-screen="entry"]').waitFor();
    assert.equal(await tv.page.locator('[data-focus="change-account"]').count(), 0, "one expired account leaves for server entry, so entry has nowhere further to go");
    assert.equal(await tv.focused(), "connect");
});

appTest("offline saved server offers Back to profiles while a saved account can open profiles", async tv => {
    await signIn(tv);
    const devices = tv.fake.devices.size;
    await tv.page.evaluate(() => {
        window.appHarness.destroy();
        const storage = window.appHarness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!);
        const offline = { ...saved.accounts[0], id: "offline", baseUrl: "https://offline.invalid", accountId: "offline" };
        storage.setItem("silo.native.accounts.v1", JSON.stringify({ accounts: [offline, ...saved.accounts], selected: offline.id }));
        window.appHarness.mount();
    });
    await tv.page.locator('[data-screen="entry"]').waitFor();
    const change = tv.page.getByRole("button", { name: "Back to profiles", exact: true });
    assert.equal(await change.count(), 1);
    await change.click();
    await tv.page.locator('.accounts-rail button').filter({ hasText: "silo.example.test" }).click();
    await tv.page.locator('.account-card').first().click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(tv.fake.devices.size, devices);
});

for (const column of ["accounts-rail", "accounts-pane", "accounts-settings"]) appTest(`D-pad reveals overflowing ${column}`, async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => {
        const storage = window.appHarness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!);
        const first = saved.accounts[0];
        saved.accounts.push(...Array.from({ length: 14 }, (_, i) => ({ ...first, id: `extra-${i}`, accountId: `extra-${i}`, username: `Extra ${i}` })));
        saved.accounts.push(...Array.from({ length: 14 }, (_, i) => ({ ...first, id: `server-${i}`, baseUrl: `https://server-${i}.invalid` })));
        storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
    });
    await tv.page.locator('[data-focus="profiles"]').click();
    if (column === "accounts-settings") {
        await tv.page.locator('[data-focus="settings"]').click();
        await tv.page.locator('[data-focus="accountServer"]').click();
        await tv.page.getByRole("button", { name: "Accounts", exact: true }).click();
    } else await tv.page.locator('[data-focus="switch-server"]').click();
    const first = tv.page.locator(`.${column} button`).first();
    await first.focus();
    const count = await tv.page.locator(`.${column} button`).count();
    let removalRevealed = false;
    for (let i = 1; i < count; i++) {
        await tv.page.keyboard.press("ArrowDown");
        if (column === "accounts-settings") {
            await tv.jump(300);
            const row = await tv.page.locator(":focus").evaluate(node => {
                const bounds = node.getBoundingClientRect();
                return { top: bounds.top, bottom: bounds.bottom, screen: window.innerHeight, key: node.getAttribute("data-focus") };
            });
            assert.ok(row.top >= 0 && row.bottom <= row.screen, JSON.stringify(row));
            if (row.key?.startsWith("remove:")) removalRevealed = true;
        }
        if (column === "accounts-rail" && i === count - 2) {
            await tv.jump(300);
            assert.ok(await tv.page.locator(".accounts-rail").evaluate(node => {
                const bounds = node.getBoundingClientRect();
                const focused = document.activeElement!.getBoundingClientRect();
                return focused.top >= bounds.top && focused.bottom <= bounds.bottom;
            }), "an intermediate server row stays visible after rebuilding the chooser");
        }
    }
    await tv.jump(300);
    if (column === "accounts-settings") assert.ok(removalRevealed, "the removal row was reached and visible");
    const bounds = await tv.page.locator(`.${column}`).evaluate(node => {
        const viewport = node.getBoundingClientRect();
        const focused = document.activeElement!.getBoundingClientRect();
        return { scroll: node.scrollTop, top: viewport.top, bottom: viewport.bottom, focusedTop: focused.top, focusedBottom: focused.bottom };
    });
    assert.ok(bounds.scroll > 0, "the overflowing column scrolls");
    assert.ok(bounds.focusedTop >= bounds.top && bounds.focusedBottom <= bounds.bottom, JSON.stringify(bounds));
});

appTest("unreadable account storage shows recovery and preserves the saved bytes", async tv => {
    await tv.page.evaluate(() => { window.appHarness.destroy(); window.appHarness.storage.failGet = true; window.appHarness.mount(); });
    await tv.page.locator('[data-screen="accounts-storage-error"]').waitFor();
    assert.equal(await tv.focused(), "retry");
    await tv.page.getByRole("button", { name: "Continue without saved accounts", exact: true }).click();
    await tv.page.locator('[data-screen="entry"]').waitFor();
    await tv.page.evaluate(() => { window.appHarness.storage.failGet = false; });
});

for (const language of ["de", "ar"]) appTest(`the saved-accounts recovery screen is drawn again in ${language} when the language file lands after it drew, keeping the focused control`, async tv => {
    const catalog = JSON.parse(readFileSync(new URL(`../../src/i18n/catalog/${language}.json`, import.meta.url), "utf8")) as Record<string, string>;
    // The shown language is set but its file has not arrived, as on a cold launch: the screen draws in English.
    await tv.page.evaluate(tag => { window.appHarness.destroy(); window.appHarness.showLanguage(tag); window.appHarness.storage.failGet = true; window.appHarness.mount(); }, language);
    await tv.page.locator('[data-screen="accounts-storage-error"]').waitFor();
    assert.equal(await tv.page.locator('[data-focus="retry"]').innerText(), "Retry");
    await tv.page.locator('[data-focus="continue"]').focus();
    await tv.page.evaluate(([tag, file]) => window.appHarness.landLanguage(tag, file), [language, catalog] as const);
    await tv.eventually(async () => (await tv.page.locator('[data-focus="retry"]').innerText()) === translate("common.retry", undefined, language), "the Retry button reads the catalog");
    assert.equal(await tv.focused(), "continue", "the control the viewer moved to keeps focus");
    await tv.page.evaluate(() => { window.appHarness.storage.failGet = false; window.appHarness.showLanguage(null); });
});

appTest("a language file landing under the open exit dialog waits for it to close, and Cancel returns to the control it was opened from", async tv => {
    const catalog = JSON.parse(readFileSync(new URL("../../src/i18n/catalog/de.json", import.meta.url), "utf8")) as Record<string, string>;
    await tv.page.evaluate(() => { window.appHarness.destroy(); window.appHarness.showLanguage("de"); window.appHarness.storage.failGet = true; window.appHarness.mount(); });
    await tv.page.locator('[data-screen="accounts-storage-error"]').waitFor();
    await tv.page.locator('[data-focus="continue"]').focus();
    await tv.remote(10009);
    await tv.page.getByRole("dialog").waitFor();
    await tv.page.evaluate(file => window.appHarness.landLanguage("de", file), catalog);
    await tv.page.evaluate(() => new Promise(resolve => window.setTimeout(resolve, 50)));
    assert.equal(await tv.page.locator('[data-focus="retry"]').innerText(), "Retry", "not redrawn under the open dialog");
    await tv.page.keyboard.press("Enter");
    await tv.page.getByRole("dialog").waitFor({ state: "detached" });
    assert.equal(await tv.focused(), "continue", "Cancel returns to the control the dialog was opened from");
    await tv.eventually(async () => (await tv.page.locator('[data-focus="retry"]').innerText()) === translate("common.retry", undefined, "de"), "the screen is drawn again once the dialog closed");
    assert.equal(await tv.focused(), "continue", "and keeps that control");
    await tv.page.evaluate(() => { window.appHarness.storage.failGet = false; window.appHarness.showLanguage(null); });
});

appTest("a language file landing while Select is held on Retry waits for the release, and the press still runs Retry", async tv => {
    const catalog = JSON.parse(readFileSync(new URL("../../src/i18n/catalog/de.json", import.meta.url), "utf8")) as Record<string, string>;
    await tv.page.evaluate(() => { window.appHarness.destroy(); window.appHarness.showLanguage("de"); window.appHarness.storage.failGet = true; window.appHarness.mount(); });
    await tv.page.locator('[data-screen="accounts-storage-error"]').waitFor();
    const retry = tv.page.locator('[data-focus="retry"]');
    await retry.focus();
    await tv.page.keyboard.down("Enter");
    await tv.page.evaluate(file => window.appHarness.landLanguage("de", file), catalog);
    // The catalog is in, but the held press keeps its own button: no redraw until the release.
    await tv.page.evaluate(() => new Promise(resolve => window.setTimeout(resolve, 50)));
    assert.equal(await retry.innerText(), "Retry", "not redrawn while Select is held");
    assert.equal(await retry.getAttribute("data-pressed"), "", "the press is still drawn on the button it started on");
    await tv.page.evaluate(() => { window.appHarness.storage.failGet = false; });
    await tv.page.keyboard.up("Enter");
    // Retry ran on release: the saved accounts read now succeeds, so the recovery screen is gone.
    await tv.page.locator('[data-screen="accounts-storage-error"]').waitFor({ state: "detached" });
    await tv.page.evaluate(() => window.appHarness.showLanguage(null));
});

appTest("failed live account selection returns to profiles without another directory write", async tv => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.evaluate(() => { window.appHarness.storage.failSet = true; });
    await tv.page.locator('.account-card').first().click();
    await tv.page.locator('[data-screen="account-selection-error"]').waitFor();
    assert.equal(await tv.page.getByRole("button", { name: "Back to profiles", exact: true }).count(), 1);
    await tv.page.getByRole("button", { name: "Back to profiles", exact: true }).click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
});

appTest("a profile-count cache write failure still opens Switch Profile", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => { window.appHarness.storage.failSet = true; });
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.locator('.profile-avatar').count(), 2);
});

appTest("Change Account keeps a session-only account usable without signing in again", async tv => {
    await tv.page.evaluate(() => { window.appHarness.keyManager.failSave = true; });
    await signIn(tv);
    const devices = tv.fake.devices.size;
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.locator('[data-view="change-account"]').waitFor();
    await tv.page.locator('.account-card').first().click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(tv.fake.devices.size, devices);
    assert.equal(tv.fake.revokedSessions.size, 0);
});

appTest("a guarded replacement reuses its live session but cannot restore after restart", async tv => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.evaluate(() => { window.appHarness.keyManager.failSave = true; });
    await tv.page.locator('[data-focus="add-account"]').click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    await approveSignIn(tv, [...tv.fake.devices.keys()].pop()!);
    const devices = tv.fake.devices.size;
    await tv.page.locator('[data-focus="change-server"]').click();
    await tv.page.locator('[data-view="change-account"]').waitFor();
    assert.equal(await tv.page.evaluate(() => JSON.parse(window.appHarness.storage.getItem("silo.native.accounts.v1")!).accounts[0].needsSignIn), true);
    await tv.page.locator('.account-card').first().click();
    await tv.page.locator('[data-screen="profiles"]').waitFor({ timeout: 3000 });
    assert.equal(tv.fake.devices.size, devices);
    await tv.page.evaluate(() => { window.appHarness.keyManager.failSave = false; window.appHarness.mount(); });
    await tv.page.locator('[data-screen="code"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="profiles"]').count(), 0);
});

appTest("a password reset refusal opens Change Account without signing out", async tv => {
    await signIn(tv);
    tv.fake.passwordChangeRequired = true;
    tv.fake.expireAccessTokens();
    await tv.page.evaluate(() => { window.appHarness.destroy(); window.appHarness.mount(); });
    await tv.page.locator('[data-screen="profiles-error"]').waitFor();
    await tv.page.getByText("Your password needs to be reset. Use the Silo mobile app or website to set a new one, then come back.").waitFor();
    assert.equal(await tv.focused(), "change-account");
    const revoked = tv.fake.revokedSessions.size;
    await tv.page.getByRole("button", { name: "Change account", exact: true }).click();
    await tv.page.locator('[data-view="change-account"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="entry"]').count(), 0, "Change account opens the account list, not server entry");
    assert.equal(tv.fake.revokedSessions.size, revoked, "changing account does not sign this one out");
    assert.equal(await tv.page.locator(".account-badge").textContent(), "CURRENT");
});

appTest("empty Change Account focuses Add server and Back returns to sign-in", async tv => {
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    await tv.remote(10009);
    await tv.page.locator('[data-view="change-account"]').waitFor();
    assert.equal(await tv.focused(), "add-server");
    assert.equal(await tv.page.getByRole("button", { name: "Add an account", exact: true }).count(), 0);
    await tv.remote(10009);
    await tv.page.locator('[data-screen="entry"]').waitFor();
});

appTest("the top bar shows a preset's flat PNG when the server's avatar URL is an SVG", async tv => {
    await tv.page.route("https://api.dicebear.com/**", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="58" height="58"/>' }));
    const items = (tv.fake.profiles.items as Record<string, unknown>[]).map(item => item.id === "p-owner" ? { ...item, avatar_url: "https://api.dicebear.com/9.x/bottts-neutral/svg?backgroundType=gradientLinear&seed=robot", avatar: "preset:dicebear:bottts-neutral:robot" } : item);
    tv.fake.profiles = { ...tv.fake.profiles, items };
    await signIn(tv);
    const source = await tv.page.locator('[data-focus="profiles"] img').getAttribute("src") ?? "";
    assert.equal(new URL(source).pathname, "/9.x/bottts-neutral/png");
    assert.equal(new URL(source).searchParams.get("backgroundType"), null);
});

appTest("an emoji avatar shows in the top bar, the profile menu and Settings instead of the initial", async tv => {
    const items = (tv.fake.profiles.items as Record<string, unknown>[]).map(item => item.id === "p-owner" ? { ...item, avatar: "\u{1F98A}", avatar_url: undefined } : item);
    tv.fake.profiles = { ...tv.fake.profiles, items };
    await signIn(tv);
    const avatar = tv.page.locator('[data-focus="profiles"] .navigation-avatar');
    assert.equal(await avatar.locator(".navigation-avatar-fallback").textContent(), "\u{1F98A}");
    assert.equal(await avatar.locator(".navigation-avatar-fallback").evaluate(node => getComputedStyle(node).fontSize), "26.1px", "ProfileAvatarView draws text at 45% of the 58 px avatar");
    await tv.page.locator('[data-focus="profiles"]').click();
    assert.equal(await tv.page.locator(".skyline-profile-header .navigation-avatar-fallback").textContent(), "\u{1F98A}");
    assert.equal(await tv.focused(), "history", "opening the menu moves focus to its first row");
});

appTest("a 200-character server name keeps every sign-out dialog's buttons on screen and focusable", async tv => {
    await signIn(tv);
    // One unbroken word: the worst case for wrapping.
    const serverName = "Livingroommedialibrary".repeat(10).slice(0, 200);
    await tv.page.evaluate(name => window.appHarness.storage.setItem("silo.native.serverBranding.v1", JSON.stringify({ "https://silo.example.test": { serverName: name } })), serverName);
    const assertReachable = async (where: string): Promise<void> => {
        const dialog = tv.page.getByRole("alertdialog").filter({ hasText: serverName.slice(0, 40) });
        await dialog.waitFor();
        const placed = await dialog.evaluate(node => {
            const inside = (box: DOMRect, frame: { left: number; top: number; right: number; bottom: number }): boolean =>
                box.width > 0 && box.height > 0 && box.left >= frame.left - 0.5 && box.right <= frame.right + 0.5 && box.top >= frame.top - 0.5 && box.bottom <= frame.bottom + 0.5;
            const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
            const card = node.getBoundingClientRect();
            const title = node.querySelector<HTMLElement>("h2");
            const message = node.querySelector<HTMLElement>("p");
            return {
                card: inside(card, viewport),
                // Titles wrap without a line limit (TVSettingsComponents.swift:507-509), and the message is never cut.
                titleUnclamped: title !== null && title.scrollHeight <= title.clientHeight && Math.round(title.getBoundingClientRect().height) > 92 && getComputedStyle(title).webkitLineClamp === "none",
                message: message !== null && inside(message.getBoundingClientRect(), viewport) && inside(message.getBoundingClientRect(), card) && message.scrollHeight <= message.clientHeight,
                buttons: [...node.querySelectorAll("button")].map(button => {
                    const box = button.getBoundingClientRect();
                    return inside(box, viewport) && inside(box, card) && document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest("button") === button;
                }),
            };
        });
        assert.deepEqual(placed, { card: true, titleUnclamped: true, message: true, buttons: [true, true] }, `${where}: the title wraps without clamping, and the message, card and both buttons stay inside the screen`);
        assert.match(await tv.focused() ?? "", /^cancel/, `${where}: Cancel takes focus`);
        await tv.page.keyboard.press("ArrowRight");
        assert.match(await tv.focused() ?? "", /^confirm/, `${where}: the remote reaches the destructive button`);
        await tv.page.keyboard.press("ArrowLeft");
        assert.match(await tv.focused() ?? "", /^cancel/, `${where}: and comes back to Cancel`);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.getByRole("alertdialog").count() === 0, `${where}: Back closes the dialog`);
    };

    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="signout"]').click();
    await assertReachable("top bar");

    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    await tv.page.locator('[data-focus="signout"]').click();
    await assertReachable("Who's watching");
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator('[data-view="home"]').waitFor();

    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.page.locator('[data-focus="settings-signout"]').click();
    await assertReachable("Settings");
    assert.equal(tv.fake.revokedSessions.size, 0, "nothing signed out");
});

appTest("Sign Out confirmation traps focus and cancellation preserves the session", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => window.appHarness.storage.setItem("silo.native.serverBranding.v1", JSON.stringify({ "https://silo.example.test": { serverName: "Living room library" } })));
    const writes = tv.fake.requests.filter(request => request.method !== "GET").length;
    await tv.page.locator('[data-focus="profiles"]').click();
    assert.equal(await tv.page.locator(".skyline-profile-server").textContent(), "LIVING ROOM LIBRARY");
    assert.equal(await tv.focused(), "history");
    await tv.page.locator('[data-focus="signout"]').focus();
    const focusColors = await tv.page.locator('[data-focus="signout"]').evaluate(node => [getComputedStyle(node).backgroundColor, getComputedStyle(node).color]);
    assert.deepEqual(focusColors, ["rgb(255, 255, 255)", "rgb(0, 0, 0)"], "Apple uses the common white focus platter for destructive menu rows");
    await tv.page.locator('[data-focus="signout"]').click();
    await tv.page.getByRole("alertdialog", { name: "Sign Out" }).waitFor();
    assert.equal(await tv.focused(), "cancel-signout");
    const dialogGeometry = await tv.page.getByRole("alertdialog", { name: "Sign Out" }).evaluate(node => {
        const style = getComputedStyle(node);
        const buttons = [...node.querySelectorAll("button")].map(button => button.getBoundingClientRect());
        return { width: `${Math.round(node.getBoundingClientRect().width)}px`, topPadding: style.paddingTop, sidePadding: style.paddingLeft, titleSize: getComputedStyle(node.querySelector("h2") as HTMLElement).fontSize, row: Math.abs((buttons[0]?.y ?? 0) - (buttons[1]?.y ?? 1)) < 1 };
    });
    // The long sign-out message wraps at 820, so the shared TVSettingsConfirmationOverlay card is 916 wide, as on Apple TV.
    assert.deepEqual(dialogGeometry, { width: "916px", topPadding: "42px", sidePadding: "48px", titleSize: capped(38), row: true });
    assert.equal(await tv.page.locator(".browse-nav").evaluate(node => (node as HTMLElement).inert), true);
    assert.equal(await tv.page.locator(".browse-nav").getAttribute("aria-hidden"), "true");
    const destination = tv.page.locator('.browse-nav [data-focus="movies"]');
    const bounds = await destination.boundingBox();
    assert.ok(bounds);
    await tv.page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    assert.equal(await tv.page.getByRole("alertdialog", { name: "Sign Out" }).isVisible(), false, "the source backdrop cancels without activating its covered destination");
    assert.equal(await tv.page.locator('.browse').getAttribute("data-view"), "home");
    assert.equal(await tv.focused(), "profiles");
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="signout"]').click();
    for (const code of [38, 37]) await tv.remote(code);
    assert.equal(await tv.focused(), "cancel-signout");
    await tv.remote(39);
    assert.equal(await tv.focused(), "confirm-signout");
    await tv.remote(40);
    assert.equal(await tv.focused(), "confirm-signout");
    await tv.remote(37);
    assert.equal(await tv.focused(), "cancel-signout");
    await tv.remote(10009);
    assert.equal(await tv.focused(), "profiles");
    assert.equal(await tv.page.locator('[data-view="home"]').isVisible(), true);
    assert.equal(tv.fake.requests.filter(request => request.method !== "GET").length, writes);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="signout"]').click();
    await tv.page.locator('[data-focus="confirm-signout"]').click();
    await tv.page.locator('[data-screen="entry"]').waitFor();
    assert.equal(await tv.page.locator(".browse").count(), 0);
});

appTest("saved-server Select enters its pane and Back returns to its rail", async tv => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.remote(10009);
    assert.equal(await tv.focused(), tv.fake.origin);
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.page.locator('.account-card:focus').count(), 1);
    await tv.remote(40);
    assert.equal(await tv.focused(), "add-account");
    await tv.remote(37);
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "add-account", "Select remembers the pane's last card");
    await tv.remote(10009);
    assert.equal(await tv.focused(), tv.fake.origin);
    assert.equal(tv.fake.revokedSessions.size, 0);
});

appTest("Add server Back returns to saved servers without changing credentials", async tv => {
    await signIn(tv);
    const saved = await tv.page.evaluate(() => [...window.appHarness.keyManager.items].filter(([alias]) => alias !== "silo.browseArtwork.v1"));
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.getByRole("button", { name: "Add server", exact: true }).click();
    await tv.page.locator('[data-screen="entry"]').waitFor();
    await tv.remote(10009);
    assert.equal(await tv.page.locator('[data-view="change-account"]').count(), 1);
    assert.deepEqual(await tv.page.evaluate(() => [...window.appHarness.keyManager.items].filter(([alias]) => alias !== "silo.browseArtwork.v1")), saved);
    assert.equal(tv.fake.revokedSessions.size, 0);
});

appTest("Remove Server holds focus while pending and reports protected-storage failure", async tv => {
    new FakeSettings(tv.fake);
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="accountServer"]').click();
    await tv.page.getByRole("button", { name: "Accounts", exact: true }).click();
    await tv.page.getByRole("button", { name: "Remove Server", exact: true }).click();
    assert.equal(await tv.focused(), "cancel");
    await tv.page.evaluate(() => { window.appHarness.keyManager.failRemove = true; window.appHarness.storage.failSet = true; });
    const hold = tv.fake.hold("/auth/logout");
    await tv.page.locator('[data-focus="confirm"]').click();
    await tv.remote(10009);
    assert.equal(await tv.page.getByRole("alertdialog").count(), 1, "Back waits for removal");
    assert.equal(await tv.page.locator('[data-focus="confirm"]').innerText(), "Removing…");
    assert.equal(await tv.focused(), "confirm");
    hold.release();
    await tv.jump(100);
    await tv.page.locator('[data-view="accounts-error"]').waitFor();
    assert.equal(await tv.focused(), "ok");
    assert.equal(await tv.page.locator(".signin-alert-title").innerText(), "Account Update");
    assert.match(await tv.page.locator(".signin-alert-text").innerText(), /Could not remove/);
    const behind = await tv.page.locator(".accounts-settings").evaluate(node => ({ inert: (node as HTMLElement).inert, opacity: getComputedStyle(node).opacity }));
    assert.deepEqual(behind, { inert: true, opacity: "0.55" });
    await tv.page.getByRole("button", { name: "OK", exact: true }).click();
    assert.equal(await tv.page.getByRole("button", { name: "Remove Server", exact: true }).count(), 1);
});

appTest("Remove Server confirmation matches the settings alert and dismissal returns to the first account", async tv => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="accountServer"]').click();
    await tv.page.getByRole("button", { name: "Accounts", exact: true }).click();
    const first = await tv.page.locator(".accounts-settings button").first().getAttribute("data-focus");
    assert.ok(first !== null && !first.startsWith("remove:"));
    await tv.page.getByRole("button", { name: "Remove Server", exact: true }).click();
    const alert = tv.page.getByRole("alertdialog");
    await alert.waitFor();
    assert.equal(await tv.focused(), "cancel");
    assert.equal(await alert.getByRole("button", { name: "Remove", exact: true }).count(), 1);
    assert.equal(await alert.getByRole("button", { name: "Remove Server", exact: true }).count(), 0);
    const presented = await alert.evaluate(node => {
        const style = getComputedStyle(node);
        const buttons = [...node.querySelectorAll("button")].map(button => button.getBoundingClientRect());
        const bounds = node.getBoundingClientRect();
        const behind = document.querySelector(".accounts-settings");
        return {
            title: node.querySelector("h2")?.textContent,
            message: node.querySelector("p")?.textContent,
            confirmation: node.classList.contains("confirm-dialog") ? "true" : null,
            // The card's outer box: TVSettingsConfirmationOverlay sizes to the 536 px button row plus 2 × 48 padding.
            width: `${Math.round(bounds.width)}px`,
            topPadding: style.paddingTop,
            sidePadding: style.paddingLeft,
            titleSize: getComputedStyle(node.querySelector("h2") as HTMLElement).fontSize,
            buttonHeight: getComputedStyle(node.querySelector("button") as HTMLElement).height,
            row: Math.abs((buttons[0]?.y ?? 0) - (buttons[1]?.y ?? 1)) < 1,
            scrim: document.querySelector(".confirm-dialog-scrim") !== null,
            behind: behind !== null,
            inert: behind instanceof HTMLElement && behind.inert,
            centerX: bounds.x + bounds.width / 2,
            centerY: bounds.y + bounds.height / 2,
        };
    });
    assert.deepEqual({
        title: presented.title,
        message: presented.message,
        confirmation: presented.confirmation,
        width: presented.width,
        topPadding: presented.topPadding,
        sidePadding: presented.sidePadding,
        titleSize: presented.titleSize,
        buttonHeight: presented.buttonHeight,
        row: presented.row,
        scrim: presented.scrim,
        behind: presented.behind,
        inert: presented.inert,
    }, {
        title: "Remove silo.example.test?",
        message: "This signs out of laura.",
        confirmation: "true",
        width: "632px",
        topPadding: "42px",
        sidePadding: "48px",
        titleSize: capped(38),
        buttonHeight: "63px",
        row: true,
        scrim: true,
        behind: true,
        inert: true,
    });
    assert.ok(Math.abs(presented.centerX - 960) < 2, JSON.stringify(presented));
    assert.ok(Math.abs(presented.centerY - 540) < 2, JSON.stringify(presented));
    await tv.remote(39);
    assert.equal(await tv.focused(), "confirm");
    await tv.remote(37);
    assert.equal(await tv.focused(), "cancel");
    await tv.remote(38);
    assert.equal(await tv.focused(), "cancel");
    await tv.remote(40);
    assert.equal(await tv.focused(), "cancel");
    await tv.page.getByRole("button", { name: "Cancel", exact: true }).click();
    await tv.page.locator('[data-view="accounts-settings"]').waitFor();
    assert.equal(await tv.focused(), first, "Cancel returns to the first account");
    await tv.page.getByRole("button", { name: "Remove Server", exact: true }).click();
    await tv.remote(10009);
    assert.equal(await tv.page.locator('[data-view="accounts-settings"]').count(), 1);
    assert.equal(await tv.focused(), first, "Back returns to the first account");
    await tv.page.getByRole("button", { name: "Remove Server", exact: true }).click();
    await tv.page.mouse.click(80, 80);
    assert.equal(await tv.page.locator('[data-view="accounts-settings"]').count(), 1);
    assert.equal(await tv.focused(), first, "the scrim cancels without activating the account list");
});

appTest("Remove Server names every account it will sign out", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => {
        const storage = window.appHarness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!) as { accounts: Record<string, unknown>[] };
        saved.accounts.push({ ...saved.accounts[0], id: "other", accountId: "other", username: "Other" });
        storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
    });
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="accountServer"]').click();
    await tv.page.getByRole("button", { name: "Accounts", exact: true }).click();
    await tv.page.getByRole("button", { name: "Remove Server", exact: true }).click();
    const alert = tv.page.getByRole("alertdialog");
    await alert.waitFor();
    assert.equal(await alert.locator("h2").innerText(), "Remove silo.example.test?");
    assert.equal(await alert.locator("p").innerText(), "This signs out of its 2 accounts.");
    assert.equal(await tv.focused(), "cancel");
});

appTest("an offline saved server reports failure and Back preserves both servers", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => {
        const storage = window.appHarness.storage;
        const directory = JSON.parse(storage.getItem("silo.native.accounts.v1")!) as { accounts: { id: string; baseUrl: string }[] };
        directory.accounts.push({ ...directory.accounts[0]!, id: "offline-account", baseUrl: "https://offline.example.test" });
        storage.setItem("silo.native.accounts.v1", JSON.stringify(directory));
    });
    const saved = await tv.page.evaluate(() => [...window.appHarness.keyManager.items].filter(([alias]) => alias !== "silo.browseArtwork.v1"));
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    const reads = tv.fake.requests.length;
    await tv.remote(37);
    await tv.remote(40);
    assert.equal(await tv.focused(), "https://offline.example.test");
    assert.equal(tv.fake.requests.length, reads, "rail focus never fetches");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "offline-account");
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-screen="entry"] .marquee-error').waitFor();
    assert.equal(await tv.focused(), "connect");
    await tv.remote(10009);
    assert.equal(await tv.page.locator('.accounts-rail button').count(), 3);
    assert.deepEqual(await tv.page.evaluate(() => [...window.appHarness.keyManager.items].filter(([alias]) => alias !== "silo.browseArtwork.v1")), saved);
    assert.equal(tv.fake.revokedSessions.size, 0);
});

appTest("an abandoned add-account answer cannot replace the saved-server selection", async tv => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    const hold = tv.fake.hold("/auth/device/start", true);
    await tv.page.locator('[data-focus="add-account"]').click();
    await tv.eventually(async () => tv.fake.devices.size === 2, "second device request");
    await tv.remote(10009);
    await tv.page.locator('[data-view="change-account"]').waitFor();
    await tv.page.locator('.account-card').first().click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    hold.release();
    await tv.jump(5000);
    assert.equal(await tv.screen(), "profiles");
    assert.equal(tv.fake.revokedSessions.size, 0);
});

for (const origin of ["home", "movies"] as const) appTest(`Change Account returns to ${origin} and opens saved accounts without signing out`, async tv => {
    await signIn(tv);
    await tv.page.locator(`[data-focus="${origin}"]`).click();
    const writes = tv.fake.requests.filter(request => request.method !== "GET").length;
    const sessions = tv.fake.devices.size;
    await tv.page.locator('[data-focus="profiles"]').click();
    assert.deepEqual(await tv.page.locator('.skyline-selector [role="menuitem"]').allTextContents(), ["History", "Settings", "Switch Profile", "Change Account", "Sign Out"]);
    assert.equal(await tv.page.getByRole("menuitem", { name: "Switch Server", exact: true }).count(), 0);
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.locator('[data-view="change-account"]').waitFor();
    assert.equal(await tv.page.locator(".browse").isVisible(), false);
    assert.equal(tv.fake.requests.filter(request => request.method !== "GET").length, writes);
    assert.equal(tv.fake.devices.size, sessions, "entry does not start another sign-in");
    assert.equal(await tv.page.locator('.account-badge').textContent(), "CURRENT");
    const geometry = await tv.page.evaluate(() => {
        const rail = document.querySelector('.accounts-rail button')!.getBoundingClientRect();
        const cardNode = document.querySelector('.account-card')!;
        // The harness pauses focus transitions; measure the final focused size.
        for (const animation of cardNode.getAnimations()) animation.finish();
        const card = cardNode.getBoundingClientRect();
        return { rail: [rail.width, rail.height], card: [card.width, card.height], headline: getComputedStyle(document.querySelector('.accounts-title')!).fontSize };
    });
    assert.deepEqual(geometry.rail, [520, 88]);
    const layout = await tv.page.evaluate(() => {
        const pane = document.querySelector('.accounts-pane')!;
        const rail = document.querySelector('.accounts-rail button')!;
        const add = document.querySelector('.accounts-rail [data-focus="add-server"]')!;
        const tile = document.querySelector('.accounts-pane [data-focus="add-account"] .account-initial')!;
        return { x: pane.getBoundingClientRect().x + 12, y: rail.getBoundingClientRect().y,
            plus: add.querySelector('[aria-hidden="true"]')?.textContent,
            fill: getComputedStyle(add).backgroundColor, gradient: getComputedStyle(tile).backgroundImage,
            scrim: document.querySelector('.accounts-scrim') !== null };
    });
    assert.equal(layout.x, 650);
    assert.ok(Math.abs(layout.y - 364) < 1, JSON.stringify(layout));
    assert.equal(layout.plus, "+");
    assert.equal(layout.fill, "rgba(0, 0, 0, 0)");
    assert.match(layout.gradient, /234, 166, 92/);
    assert.equal(layout.scrim, true);
    assert.equal(geometry.headline, capped(88));
    // Focus grows the 760 by 128 card by Apple's 1.03 scale.
    assert.ok(Math.abs(geometry.card[0]! - 760 * 1.03) < .1);
    assert.ok(Math.abs(geometry.card[1]! - 128 * 1.03) < .1);
    assert.equal(await tv.page.getByRole('button', { name: 'Add', exact: true }).count(), 0, "tvOS has direct add-account and add-server actions");
    await tv.remote(10009);
    assert.equal(await tv.page.locator('.accounts-rail button:focus').evaluate(node => {
        for (const animation of node.getAnimations()) animation.finish();
        return getComputedStyle(node).backgroundColor;
    }), "rgb(237, 237, 237)");
    await tv.remote(10009);
    assert.equal(await tv.focused(), origin);
    assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "false");
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.locator('[data-view="change-account"]').waitFor();
    await tv.page.locator('.account-card').first().click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="code"]').count(), 0, "the saved account restores");
});

async function startMovie(tv: Tv, id = "movie:m0001"): Promise<void> {
    await tv.page.locator(`.browse-card:not(.skyline-continue)[data-focus="${id}"]`).first().click();
    await tv.page.getByRole("button", { name: /^(Play|Start Over)$/ }).click();
    await prepare(tv);
}

// #27: one remote journey that keeps focus and context through paging, loading, a failure, playback and Back, on the real player.
appTest("remote navigation keeps focus and context through Browse paging, a failed Details load, playback and Back (#27)", async (tv, playback, catalog) => {
    // A second Browse page needs more than 100 films.
    for (let i = 61; i <= 260; i++) catalog.add({ id: `movie:m${String(i).padStart(4, "0")}`, type: "movie", title: `Movie ${String(i).padStart(4, "0")}`, libraryId: "12", year: 1990 + (i % 30) });
    const card = "movie:m0106";
    // Its own file, so the play request names this title rather than the default one.
    catalog.fileIds.set(card, "43");
    playback.items.set(card, ["43"]);
    await signIn(tv);
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.locator('[data-view="library:12"] [data-focus="movie:m0001"]').first().waitFor();
    await selectLibraryMode(tv, "Browse");
    await tv.eventually(async () => await tv.page.locator('.catalog-grid .browse-card').count() === 100, "first Browse page");
    // Paging: the last row asks for the next page, and Down then lands on it.
    const pageTwo = tv.fake.hold("/catalog/query", true);
    const readsBefore = tv.fake.requests.length;
    const edge = await tv.page.locator('.catalog-grid .browse-card').last().getAttribute("data-focus");
    await tv.page.locator('.catalog-grid .browse-card').last().focus();
    await tv.remote(37);
    await tv.remote(39);
    await tv.jump(300);
    await tv.eventually(async () => tv.fake.requests.slice(readsBefore).some(request => request.path.startsWith("/catalog/query") && request.body?.cursor !== undefined), "the second page is asked for");
    assert.equal(await tv.focused(), edge, "the edge card keeps focus while the next page is out");
    assert.equal(await tv.page.locator('.catalog-grid .browse-card').count(), 100);
    pageTwo.release();
    await tv.eventually(async () => await tv.page.locator('.catalog-grid .browse-card').count() === 200, "second Browse page");
    assert.equal(await tv.focused(), edge, "the edge card keeps focus when the page lands");
    await tv.remote(40);
    assert.equal(await tv.focused(), card, "focus is on the second page");
    // Loading: the title's Details read is refused, but its answer is held, so the loading page holds focus.
    const details = `/catalog/items/${encodeURIComponent(card)}`;
    catalog.failNext(details, problem(400, "validation_failed", "Unavailable"));
    const held = tv.fake.hold(details, true);
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === "loading", "the loading page takes focus");
    await tv.jump(5000);
    assert.equal(await tv.focused(), "loading", "the loading page keeps focus while the read is out");
    assert.equal(await tv.page.locator(".details-failure").count(), 0);
    // Failure: the refusal arrives, and the failure page takes focus on Try Again.
    // The refusal shows the failure page by itself. Jumping the clock here raced the reply: on a busy runner the load's timeout fired first.
    held.release();
    await tv.page.locator(".details-failure").waitFor();
    assert.equal(await tv.focused(), "retry", "the failure page takes focus on its retry");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === "play", "Details loads with Play focused");
    // Playback through the real player, for the chosen title.
    await tv.page.keyboard.press("Enter");
    await prepare(tv);
    const starts = tv.fake.requests.filter(request => request.path === "/playback/start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0]?.body?.file_id, "43", "the play request is for the chosen card's file");
    // Back from the player returns to Details on Play.
    await leavePlayer(tv);
    await tv.page.locator(`[data-view="item:${card}"]`).waitFor();
    assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
    await tv.eventually(async () => await tv.focused() === "play", "returning from playback restores Play");
    // Back returns to Browse with both pages and the same card focused.
    await tv.remote(10009);
    await tv.page.locator('[data-view="library:12"]').waitFor();
    await tv.eventually(async () => await tv.focused() === card, "Back restores the second-page card");
    assert.equal(await tv.page.locator('.catalog-grid .browse-card').count(), 200, "both pages are kept");
});

async function prepare(tv: Tv): Promise<void> {
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.pendingPrepares > 0), "AVPlay preparation");
    await tv.page.evaluate(() => {
        const avplay = window.appHarness.avplay;
        avplay.finishPrepare();
        if (avplay.calls[avplay.calls.length - 1]?.startsWith("seekTo") === true) {
            avplay.finishSeek();
        }
    });
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PLAYING"), "playback");
}

/** The requests a speed retest can make, in order. */
function speedRequests(tv: Tv): string[] {
    return tv.fake.requests.filter(request => request.path === "/playback/connection" || request.path.startsWith("/playback/bandwidth-probe")).map(request => `${request.method} ${request.path}`);
}

/** Serves a first-strike learned limit whose retest falls `ms` from now, and refuses the test itself. */
function serveRetest(tv: Tv, features: (all: string[]) => string[], retestAfter: () => number): void {
    const raw = fixture("playback_capability_available");
    tv.fake.extraRoutes.unshift((method, path) => {
        if (method === "GET" && path === "/playback/capabilities") return { status: 200, body: { ...raw, features: features(raw.features as string[]), bandwidth_probe_url: `${tv.fake.origin}/api/v2/playback/bandwidth-probe?media_path=true` } };
        if (method === "GET" && path === "/playback/connection") {
            const at = retestAfter();
            return { status: 200, body: { connection: "remote", learned_limit: { kbps: 44_000, observed_at: new Date(at - 600_000).toISOString(), expires_at: new Date(at + 600_000).toISOString() }, retest_after: new Date(at).toISOString() } };
        }
        if (method === "GET" && path.startsWith("/playback/bandwidth-probe?")) return { status: 503, text: "" };
        return undefined;
    });
}

async function playFromHome(tv: Tv): Promise<void> {
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().focus();
    await tv.remote(415);
}

const RETEST_READ = "GET /playback/connection";
const RETEST_PROBE = "GET /playback/bandwidth-probe?media_path=true&size=100000000";

appTest("a learned limit is retested once after playback, when its time passes and the app is idle (#1351)", async tv => {
    let retestAt = 0;
    serveRetest(tv, all => all, () => retestAt);
    await signIn(tv, true);
    await tv.jump(60_000);
    assert.deepEqual(speedRequests(tv), [], "nothing is read before a server answers with the feature");
    await playFromHome(tv);
    await prepare(tv);
    await pauseTvClock(tv);
    retestAt = await tv.page.evaluate(() => Date.now()) + 300_000;
    await tv.jump(120_000);
    assert.deepEqual(speedRequests(tv), [], "nothing is read during playback");
    // The controls have hidden themselves by now, so one Back leaves.
    await tv.remote(10009);
    await tv.eventually(async () => await tv.focused() === "movie:m0001", "Home again");
    const view = await tv.page.locator("[data-view]").first().getAttribute("data-view");
    await tv.jump(4_000);
    assert.deepEqual(speedRequests(tv), []);
    await tv.jump(1_500);
    await tv.eventually(async () => speedRequests(tv).length === 1 && tv.pendingReplies === 0, "connection read");
    assert.deepEqual(speedRequests(tv), [RETEST_READ]);
    await tv.jump(retestAt - await tv.page.evaluate(() => Date.now()) - 1_000);
    assert.deepEqual(speedRequests(tv), [RETEST_READ]);
    await tv.jump(1_000);
    await tv.eventually(async () => speedRequests(tv).length === 2 && tv.pendingReplies === 0, "quick test");
    assert.deepEqual(speedRequests(tv), [RETEST_READ, RETEST_PROBE]);
    assert.equal(await tv.focused(), "movie:m0001", "the test leaves focus alone");
    assert.equal(await tv.page.locator("[data-view]").first().getAttribute("data-view"), view);
    // Coming back to the app reads again, and the used time is not tested twice.
    await visibility(tv, true);
    await visibility(tv, false);
    await tv.jump(5_000);
    await tv.eventually(async () => speedRequests(tv).length === 3 && tv.pendingReplies === 0, "read on return");
    await tv.jump(300_000);
    assert.deepEqual(speedRequests(tv), [RETEST_READ, RETEST_PROBE, RETEST_READ]);
});

appTest("playing a title stops a running retest without waiting for it (#1351)", async tv => {
    const retestAt = await tv.page.evaluate(() => Date.now());
    serveRetest(tv, all => all, () => retestAt);
    await signIn(tv, true);
    await playFromHome(tv);
    await prepare(tv);
    await tv.jump(120_000);
    // The controls have hidden themselves by now, so one Back leaves.
    await tv.remote(10009);
    await tv.eventually(async () => await tv.focused() === "movie:m0001", "Home again");
    const hold = tv.fake.hold("/playback/bandwidth-probe");
    await tv.jump(5_000);
    await tv.eventually(async () => speedRequests(tv).includes(RETEST_PROBE), "quick test");
    const stopped = tv.page.waitForEvent("requestfailed", request => request.url().includes("/playback/bandwidth-probe?"));
    await playFromHome(tv);
    await stopped;
    await tv.eventually(async () => tv.fake.requests.filter(request => request.path === "/playback/start").length === 2, "second start");
    hold.release();
    await prepare(tv);
    await tv.jump(300_000);
    assert.deepEqual(speedRequests(tv), [RETEST_READ, RETEST_PROBE]);
});

appTest("opening and closing Catch Up is still playback, so nothing is read or tested (#1351)", async tv => {
    const retestAt = await tv.page.evaluate(() => Date.now());
    serveRetest(tv, all => all, () => retestAt);
    tv.fake.script("/capabilities/watch-companion", { status: 200, body: { state: "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: true } });
    tv.fake.script("/watch/movie%3Am0001/companion?file_id=42&app_language=en", { status: 200, body: { chip_hidden: false, earlier_available: false, previously: { state: "empty" }, last_season: { state: "empty" } } });
    const lines = { state: "ready", fallback: false, lines: [{ text: "Run.", start_seconds: 1190, end_seconds: 1191 }] };
    tv.fake.extraRoutes.unshift((method, path) => method === "GET" && path.startsWith("/watch/movie%3Am0001/dialogue/lines?") ? { status: 200, body: lines } : undefined);
    await signIn(tv, true);
    await playFromHome(tv);
    await prepare(tv);
    await tv.page.locator('[data-focus="companion"]:not([hidden])').waitFor({ state: "attached" });
    await tv.jump(90_000);
    // The first press shows the controls again.
    await tv.remote(13);
    await tv.page.locator('[data-focus="companion"]').click();
    await tv.page.locator('[data-focus="companion-line-0"]').waitFor();
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PAUSED");
    await tv.jump(90_000);
    assert.equal(await tv.page.locator(".companion").isVisible(), true);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PAUSED");
    assert.deepEqual(speedRequests(tv), [], "Catch Up is open");
    await tv.remote(10009);
    assert.equal(await tv.page.locator(".companion").count(), 0);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PLAYING");
    await tv.jump(90_000);
    assert.deepEqual(speedRequests(tv), [], "Catch Up closed and the film plays on");
    await tv.remote(10009);
    await tv.eventually(async () => await tv.focused() === "movie:m0001", "Home again");
    await tv.jump(5_000);
    await tv.eventually(async () => speedRequests(tv).length === 2 && tv.pendingReplies === 0, "read and quick test");
    assert.deepEqual(speedRequests(tv), [RETEST_READ, RETEST_PROBE], "leaving the player is what ends playback");
});

appTest("switching Profile drops a waiting retest (#1351)", async tv => {
    let retestAt = 0;
    serveRetest(tv, all => all, () => retestAt);
    await signIn(tv, true);
    await playFromHome(tv);
    await prepare(tv);
    retestAt = await tv.page.evaluate(() => Date.now()) + 300_000;
    await leavePlayer(tv);
    await tv.eventually(async () => await tv.focused() === "movie:m0001", "Home again");
    await tv.jump(5_000);
    await tv.eventually(async () => speedRequests(tv).length === 1 && tv.pendingReplies === 0, "connection read");
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-focus="profile:p-owner"]').waitFor();
    await tv.jump(600_000);
    assert.deepEqual(speedRequests(tv), [RETEST_READ]);
});

appTest("the read Settings makes is enough for a retest, and Settings keeps its focus (#1351)", async tv => {
    const retestAt = await tv.page.evaluate(() => Date.now()) + 600_000;
    serveRetest(tv, all => all, () => retestAt);
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.eventually(async () => speedRequests(tv).length === 1 && tv.pendingReplies === 0, "Settings' connection read");
    await tv.page.locator('[data-focus="playback"]').click();
    await tv.page.locator('[data-focus="connection-speed"]').focus();
    await tv.jump(retestAt - await tv.page.evaluate(() => Date.now()) - 5_000);
    assert.deepEqual(speedRequests(tv), [RETEST_READ]);
    await tv.jump(5_000);
    await tv.eventually(async () => speedRequests(tv).length === 2 && tv.pendingReplies === 0, "quick test");
    await afterPaint(tv);
    assert.deepEqual(speedRequests(tv), [RETEST_READ, RETEST_PROBE]);
    assert.equal(await tv.focused(), "connection-speed");
});

appTest("a video that ends offline is followed by a read once the TV reconnects (#1351)", async tv => {
    const retestAt = await tv.page.evaluate(() => Date.now());
    serveRetest(tv, all => all, () => retestAt);
    await signIn(tv, true);
    await playFromHome(tv);
    await prepare(tv);
    await tv.jump(120_000);
    await tv.page.context().setOffline(true);
    // The controls have hidden themselves by now, so one Back leaves.
    await tv.remote(10009);
    await tv.eventually(async () => await tv.focused() === "movie:m0001", "Home again");
    await tv.jump(60_000);
    assert.deepEqual(speedRequests(tv), [], "nothing is read offline");
    await tv.page.context().setOffline(false);
    await tv.page.waitForFunction(() => navigator.onLine);
    await tv.jump(4_000);
    assert.deepEqual(speedRequests(tv), []);
    await tv.jump(1_500);
    await tv.eventually(async () => speedRequests(tv).length === 2 && tv.pendingReplies === 0, "read and quick test");
    assert.deepEqual(speedRequests(tv), [RETEST_READ, RETEST_PROBE]);
});

appTest("a Test speed the server refuses for now also holds the retest until its Retry-After (#1351)", async tv => {
    const retestAt = await tv.page.evaluate(() => Date.now()) + 300_000;
    serveRetest(tv, all => all, () => retestAt);
    const manual = "GET /playback/bandwidth-probe?media_path=true&size=1000000000";
    tv.fake.extraRoutes.unshift((method, path) => method === "GET" && path.endsWith("size=1000000000") ? { status: 429, headers: { "Retry-After": "90" }, body: { title: "wait" } } : undefined);
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.eventually(async () => speedRequests(tv).length === 1 && tv.pendingReplies === 0, "Settings' connection read");
    await tv.page.locator('[data-focus="playback"]').click();
    await tv.page.locator('[data-focus="connection-speed"]').focus();
    await pauseTvClock(tv);
    await tv.jump(retestAt - await tv.page.evaluate(() => Date.now()) - 10_000);
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => speedRequests(tv).length === 2 && tv.pendingReplies === 0, "Test speed");
    const early = tv.page.waitForRequest(request => request.url().endsWith("size=100000000"), { timeout: 1_000 }).then(() => true, () => false);
    await tv.jump(89_000);
    assert.equal(await early, false, "the retest came due and waits");
    assert.deepEqual(speedRequests(tv), [RETEST_READ, manual]);
    await tv.jump(2_000);
    await tv.eventually(async () => speedRequests(tv).length === 3 && tv.pendingReplies === 0, "quick test");
    assert.deepEqual(speedRequests(tv), [RETEST_READ, manual, RETEST_PROBE]);
});

for (const leaves of [false, true]) appTest(`resetting the learned limit drops its retest even when ${leaves ? "the viewer leaves before the answer" : "Settings cannot read again"} (#1351)`, async tv => {
    const retestAt = await tv.page.evaluate(() => Date.now()) + 300_000;
    serveRetest(tv, all => [...new Set([...all, "buffering_quality_v1"])], () => retestAt);
    let reset = false;
    tv.fake.extraRoutes.unshift((method, path) => {
        if (method === "DELETE" && path === "/playback/connection/learned-limit") { reset = true; return { status: 204 }; }
        return reset && method === "GET" && path === "/playback/connection" ? { status: 503, text: "" } : undefined;
    });
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.eventually(async () => speedRequests(tv).length === 1 && tv.pendingReplies === 0, "Settings' connection read");
    await tv.page.locator('[data-focus="playback"]').click();
    await tv.page.locator('[data-focus="learned-limit"]').focus();
    const hold = leaves ? tv.fake.hold("/playback/connection/learned-limit") : undefined;
    await tv.page.keyboard.press("Enter");
    if (hold !== undefined) {
        await tv.eventually(async () => tv.fake.requests.some(request => request.method === "DELETE"), "Reset sent");
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.locator('[data-focus="learned-limit"]').count() === 0, "Settings closed");
        reset = true;
        hold.release();
    }
    await tv.eventually(async () => reset && tv.pendingReplies === 0, "Reset");
    const probed = tv.page.waitForRequest(request => request.url().includes("/playback/bandwidth-probe?"), { timeout: 1_000 }).then(() => true, () => false);
    await tv.jump(400_000);
    assert.equal(await probed, false, "nothing is tested for a limit that is gone");
});

appTest("a server without connection_recovery_v1 sees no new request after playback, on return or on reconnect (#1351)", async tv => {
    const retestAt = await tv.page.evaluate(() => Date.now());
    serveRetest(tv, all => all.filter(feature => feature !== "connection_recovery_v1"), () => retestAt);
    await signIn(tv, true);
    await playFromHome(tv);
    await prepare(tv);
    await tv.jump(120_000);
    // The controls have hidden themselves by now, so one Back leaves.
    await tv.remote(10009);
    await tv.eventually(async () => await tv.focused() === "movie:m0001", "Home again");
    const capabilities = tv.fake.requests.filter(request => request.path === "/playback/capabilities").length;
    await tv.jump(120_000);
    await visibility(tv, true);
    await visibility(tv, false);
    await tv.jump(120_000);
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 1, "the Profile stays open on return");
    await tv.page.evaluate(() => window.dispatchEvent(new Event("online")));
    await tv.jump(120_000);
    assert.deepEqual(speedRequests(tv), []);
    assert.equal(tv.fake.requests.filter(request => request.path === "/playback/capabilities").length, capabilities);
});

async function visibility(tv: Tv, hidden: boolean): Promise<void> {
    await tv.page.evaluate((hidden) => {
        Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
        document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
}

appTest("profile selection expiry refreshes an open picker and retires its old Back action", async tv => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Switch Profile", exact: true }).click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    const readsBefore = tv.fake.requests.length;
    await visibility(tv, true);
    await visibility(tv, false);
    await tv.jump(0);
    // Back is retired by the refreshed picker, so press it only after the foreground reads have answered.
    await tv.eventually(async () => tv.fake.requests.length > readsBefore && tv.pendingReplies === 0, "foreground reads answered");
    await afterPaint(tv);
    await tv.remote(10009);
    await tv.jump(0);
    assert.equal(await tv.page.locator('[data-screen="profiles"]').count(), 1);
    assert.equal(await tv.page.locator('[data-view="home"]').count(), 0);
});

appTest("a return that needs a choice stops playback and asks which account when several are saved", async tv => {
    await signIn(tv);
    await tv.page.evaluate(() => {
        const storage = window.appHarness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!) as { accounts: Record<string, unknown>[] };
        // An account that must sign in again still counts.
        saved.accounts.push({ ...saved.accounts[0], id: "alex", accountId: "alex", username: "alex", needsSignIn: true });
        storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
    });
    await startMovie(tv);
    await visibility(tv, true);
    await visibility(tv, false);
    await tv.page.locator('[data-view="change-account"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="player"], [data-view], [data-screen]').count(), 1, "only Change Account is on screen");
    assert.deepEqual(await tv.page.evaluate(() => [window.appHarness.avplay.state, window.appHarness.avplay.calls.pop()]), ["NONE", "close"], "AVPlay stopped");
    // A second hide and return, with no Profile open, leaves the question up.
    await visibility(tv, true);
    await visibility(tv, false);
    assert.equal(await tv.page.locator('[data-view="change-account"]').count(), 1);
});

for (const reduced of [false, true]) {
    appTest(`foreground validation fences a second hide in ${reduced ? "reduced" : "normal"} motion`, async (tv, playback) => {
        await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
        await signIn(tv, true);
        await startMovie(tv);
        await tv.page.evaluate(() => window.appHarness.avplay.tick(32000));
        await tv.remote(19);
        await visibility(tv, true);
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.calls.includes("suspend")), "AVPlay suspended on hide");
        const gate = tv.fake.hold("/playback/capabilities");
        const reads = tv.fake.requests.filter(r => r.path === "/playback/capabilities").length;
        await visibility(tv, false);
        await tv.eventually(async () => tv.fake.requests.filter(r => r.path === "/playback/capabilities").length === reads + 1, "foreground validation");
        await tv.eventually(async () => await tv.page.locator(".player-alert-notice .player-alert-title").isVisible() && await tv.page.locator(".player-alert-notice .player-alert-title").textContent() === "Reconnecting…", "foreground validation has a loading state");
        await visibility(tv, true);
        gate.release();
        for (let i = 0; i < 5; i++) await tv.jump(0);
        assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.calls.filter(c => c.startsWith("restoreAsync")).length), 0);
        assert.equal(tv.fake.requests.filter(r => r.method === "DELETE" && r.path.startsWith("/playback/")).length, 0);
        await visibility(tv, false);
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.calls.some(c => c.startsWith("restoreAsync"))), "authorized restore");
        await tv.page.evaluate(() => window.appHarness.avplay.finishRestore());
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PAUSED"), "retained pause intent");
        assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.positionMs), 32000);
        assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").length, 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "player");
        await tv.remote(10009);
        await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
        await tv.eventually(async () => [...playback.sessions.values()].every(s => s.receipt !== undefined), "warm session stopped on Back");
    }, true);

    appTest(`connection recovery resumes the same session in ${reduced ? "reduced" : "normal"} motion`, async (tv, playback) => {
        await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
        await signIn(tv);
        await startMovie(tv);
        const id = [...playback.sessions.keys()][0];
        assert.ok(id !== undefined);
        const path = `/playback/${id}/replan`;
        tv.fake.script(path, { status: 503 });
        playback.next.push({ timeline: { source_start_seconds: 32, player_start_seconds: 32, timeline_offset_seconds: 0 } });
        await tv.page.evaluate(() => {
            window.appHarness.avplay.tick(32000);
            window.appHarness.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        });
        await tv.page.locator(".player-alert-notice .player-alert-title", { hasText: "Reconnecting…" }).waitFor();
        await tv.jump(1000);
        await tv.eventually(async () => tv.fake.requests.filter(r => r.path === path).length === 1, "first reconnect");
        await tv.jump(2000);
        await prepare(tv);
        const replans = tv.fake.requests.filter(r => r.path === path);
        assert.equal(replans.length, 2);
        assert.ok(replans.every(r => r.body?.operation === "track_change" && r.body.position_seconds === 32 && !("failure" in r.body)));
        assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").length, 1);
        assert.equal(playback.session(id).receipt, undefined);
        assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.positionMs), 32000);
        await leavePlayer(tv);
        await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
        await tv.eventually(async () => playback.session(id).receipt !== undefined, "recovered session stopped on Back");
    }, true);
}

appTest("natural episode EOF offers manual Play Now and Stop returns to origin", async (tv, playback, catalog) => {
    for (const id of ["episode:s1e12", "episode:s1e13"]) {
        catalog.fileIds.set(id, "42");
        playback.items.set(id, ["42"]);
    }
    await signIn(tv);
    await tv.page.locator('.skyline-continue[data-focus="episode:s1e12"]').focus();
    await tv.remote(415);
    await prepare(tv);
    await tv.page.evaluate(() => { window.appHarness.avplay.tick(7199_000); window.appHarness.avplay.listener?.onstreamcompleted(); });
    await tv.page.locator('[data-focus="play-next"]').and(tv.page.getByRole("button", { name: "Next episode", exact: true })).waitFor();
    assert.equal(await tv.page.locator(".player-alert-notice").isHidden(), true);
    // The heading names the episode as Apple's card does: its code, then its title (#697).
    assert.equal(await tv.page.getByRole("heading", { name: "S1:E3 · Harbor Lights chapter 1.3", exact: true }).count(), 1);
    assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").length, 1);
    assert.equal(tv.fake.requests.filter(r => r.method === "DELETE").length, 1);
    await tv.remote(413);
    await tv.page.locator('[data-view="home"]').waitFor();
    assert.equal(await tv.focused(), "episode:s1e12");
}, true);

/**
 * Up Next's lookup starts at the first frame, as Apple's does (#698). It is a chain of reads, and between two of them none is pending, so
 * wait until none is pending and none has followed for 25 polls before a test counts the reads the end of playback makes.
 */
async function settleUpNextLookup(tv: Tv): Promise<void> {
    let seen = -1;
    let quiet = 0;
    await tv.eventually(async () => {
        const count = tv.fake.requests.length;
        quiet = tv.pendingReplies === 0 && count === seen ? quiet + 1 : 0;
        seen = count;
        return quiet >= 25 && tv.fake.requests.some(r => r.path.startsWith("/home/sections"));
    }, "Up Next lookup at the first frame");
}

async function startEpisode(tv: Tv, playback: FakePlayback, catalog: FakeCatalog, id = "episode:s1e12"): Promise<void> {
    catalog.fileIds.set(id, "42");
    catalog.fileIds.set("episode:s1e13", "43");
    playback.items.set(id, ["42"]);
    playback.items.set("episode:s1e13", ["43"]);
    const household = catalog.households.get("p-owner");
    assert.ok(household !== undefined);
    household.sections[0]?.items.push(id);
    await signIn(tv);
    await tv.page.locator(`.skyline-continue[data-focus="${id}"]`).first().focus();
    await tv.remote(415);
    await prepare(tv);
    await settleUpNextLookup(tv);
}

for (const reduced of [false, true]) {
    appTest(`EOF remote journey preserves focus, one START and origin in ${reduced ? "reduced" : "normal"} motion`, async (tv, playback, catalog) => {
        await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
        catalog.persistStops = false;
        await startEpisode(tv, playback, catalog);
        const watchReads = tv.fake.requests.filter(r => r.path.startsWith("/watch/")).length;
        const id = [...playback.sessions.keys()][0];
        assert.ok(id !== undefined);
        const stop = tv.fake.hold(`/playback/${id}`);
        const deck = tv.fake.hold("/home/sections");
        const deckReads = tv.fake.requests.filter(r => r.path.startsWith("/home/sections")).length;
        // Inside the 7200-second plan's natural end, before the 30-second prompt opens over video.
        await tv.page.evaluate(() => { window.appHarness.avplay.tick(7110_000); window.appHarness.avplay.listener?.onstreamcompleted(); });
        await tv.page.getByText("Finding the next episode", { exact: true }).waitFor();
        assert.equal(await tv.focused(), "back");
        assert.equal(tv.fake.requests.filter(r => r.path.startsWith("/watch/")).length, watchReads, "EOF must wait for STOP before reading the next episode");
        stop.release();
        await tv.page.locator('[data-focus="play-next"]').and(tv.page.getByRole("button", { name: "Next episode", exact: true })).waitFor();
        assert.equal(await tv.page.locator('[data-focus="keep-watching"]').isHidden(), true);
        assert.equal(await tv.page.locator(".player-alert-notice").isHidden(), true);
        assert.equal(await tv.focused(), "back", "adding a next action must not move surviving focus");
        // The old screen had no background On Deck reads; hold them outside the focus-only assertion.
        await tv.eventually(async () => tv.fake.requests.filter(r => r.path.startsWith("/home/sections")).length > deckReads, "On Deck read");
        const requests = tv.fake.requests.length;
        await tv.remote(37);
        await tv.remote(37);
        assert.equal(await tv.focused(), "play-next");
        await tv.remote(39);
        await tv.remote(37);
        assert.equal(tv.fake.requests.length, requests, "focus movement must never fetch");
        deck.release();
        assert.equal(await tv.page.getByText(/saved|completed/i).count(), 0);
        await tv.remote(13);
        await tv.remote(13);
        await prepare(tv);
        const starts = tv.fake.requests.filter(r => r.path === "/playback/start");
        assert.equal(starts.length, 2);
        assert.equal(starts[1]?.body?.file_id, "43");
        assert.equal(starts[1]?.body?.start_position, 0);
        await leavePlayer(tv);
        await tv.page.locator('[data-view="home"]').waitFor();
        assert.equal(await tv.focused(), "episode:s1e12");
        assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").length, 2);
    }, true);
}

appTest("an early stop warns once for six seconds and focuses a late next episode (#1360)", async (tv, playback, catalog) => {
    await startEpisode(tv, playback, catalog);
    await pauseTvClock(tv);
    const [id] = playback.sessions.keys();
    assert.ok(id);
    const stop = tv.fake.hold(`/playback/${id}`);
    const lookup = tv.fake.hold("/watch/episode%3As1e12");
    const deck = tv.fake.hold("/home/sections");
    await tv.page.evaluate(() => {
        window.appHarness.avplay.tick(600000);
        window.appHarness.avplay.listener?.onstreamcompleted();
    });
    const notice = tv.page.locator(".player-alert-notice");
    assert.equal(await notice.isVisible(), true);
    assert.equal(await notice.locator(".player-alert-title").innerText(), "Connection lost");
    assert.equal(await notice.locator(".player-alert-detail").innerText(), "Lost connection to the server before the episode finished.");
    await tv.jump(1000);
    stop.release();
    await tv.page.locator('[data-focus="keep-watching"]').waitFor();
    assert.equal(await tv.focused(), "keep-watching");
    await tv.jump(2000);
    lookup.release();
    await tv.page.locator('[data-focus="play-next"]').waitFor();
    assert.equal(await tv.focused(), "play-next");
    await tv.remote(39);
    assert.equal(await tv.focused(), "keep-watching");
    await tv.jump(2999);
    assert.equal(await notice.isVisible(), true);
    await tv.jump(1);
    assert.equal(await notice.isHidden(), true);
    deck.release();
    await tv.page.locator(".player-next-card").first().waitFor();
    assert.equal(await notice.isHidden(), true);
    assert.equal(await tv.focused(), "keep-watching");
}, true);

appTest("Back during EOF STOP restores Browse and late answers cannot show continuation", async (tv, playback, catalog) => {
    await startEpisode(tv, playback, catalog);
    const watchReads = tv.fake.requests.filter(r => r.path.startsWith("/watch/")).length;
    const id = [...playback.sessions.keys()][0];
    assert.ok(id !== undefined);
    const stop = tv.fake.hold(`/playback/${id}`, true);
    await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
    await tv.page.getByText("Finding the next episode", { exact: true }).waitFor();
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    stop.release();
    await tv.jump(0);
    assert.equal(await tv.focused(), "episode:s1e12");
    assert.equal(await tv.page.locator('[data-focus="play-next"]:visible').count(), 0);
    assert.equal(tv.fake.requests.filter(r => r.path.startsWith("/watch/")).length, watchReads, "abandoned EOF must not read the next episode");
}, true);

for (const reduced of [false, true]) {
    appTest(`expired progress at EOF offers only Back in ${reduced ? "reduced" : "normal"} motion`, async (tv, playback, catalog) => {
        await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
        await startEpisode(tv, playback, catalog);
        const id = [...playback.sessions.keys()][0];
        assert.ok(id !== undefined);
        const progress = tv.fake.hold(`/playback/${id}/progress`);
        playback.sessions.delete(id);
        await tv.jump(10000);
        await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
        await tv.page.getByText("Finding the next episode", { exact: true }).waitFor();
        progress.release();
        await tv.page.getByText("Playback progress could not be recorded.", { exact: true }).waitFor();
        assert.equal(await tv.page.getByRole("button", { name: "Retry", exact: true }).count(), 0);
        assert.equal(await tv.page.locator('[data-focus="play-next"]:visible').count(), 0);
        assert.equal(await tv.focused(), "back");
        assert.equal(tv.fake.requests.filter(request => request.method === "DELETE").length, 0);
        assert.equal(tv.fake.requests.filter(request => request.path === "/playback/start").length, 1);
        await tv.remote(13);
        await tv.page.locator('[data-view="home"]').waitFor();
        assert.equal(await tv.focused(), "episode:s1e12");
    }, true);
}

for (const reduced of [false, true]) {
    appTest(`EOF STOP on an expired session offers only Back in ${reduced ? "reduced" : "normal"} motion`, async (tv, playback, catalog) => {
        await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
        await startEpisode(tv, playback, catalog);
        const id = [...playback.sessions.keys()][0];
        assert.ok(id !== undefined);
        playback.sessions.delete(id);
        await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
        await tv.page.getByText("Playback progress could not be recorded.", { exact: true }).waitFor();
        assert.equal(await tv.page.getByRole("button", { name: "Retry", exact: true }).count(), 0);
        assert.equal(await tv.page.locator('[data-focus="play-next"]:visible').count(), 0);
        assert.equal(await tv.focused(), "back");
        assert.equal(tv.fake.requests.filter(r => r.method === "DELETE").length, 1);
        await tv.remote(13);
        await tv.page.locator('[data-view="home"]').waitFor();
    }, true);
}

appTest("EOF during a refused subtitle change still offers manual continuation", async (tv, playback, catalog) => {
    await startEpisode(tv, playback, catalog);
    const id = [...playback.sessions.keys()][0];
    assert.ok(id !== undefined);
    playback.next.push({ terminal: "adaptation_unavailable" });
    const response = tv.fake.hold(`/playback/${id}/replan`);
    assert.equal(await tv.focused(), "pause");
    await tv.remote(39);
    assert.equal(await tv.focused(), "subtitles");
    await tv.remote(13);
    assert.equal(await tv.page.locator('.player-transport [data-focus="subtitles"]').getAttribute("aria-expanded"), "true");
    assert.equal(await tv.focused(), "subtitle-primary");
    await tv.remote(13);
    await tv.page.locator('.player-menu [data-focus="file:42:subtitle:0"]').click();
    assert.equal(await tv.focused(), "subtitles");
    await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
    assert.equal(tv.fake.requests.filter(r => r.method === "DELETE").length, 0);
    response.release();
    await tv.page.locator('[data-focus="play-next"]').and(tv.page.getByRole("button", { name: "Next episode", exact: true })).waitFor();
    assert.equal(tv.fake.requests.filter(r => r.method === "DELETE").length, 1);
    assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").length, 1);
}, true);

appTest("EOF read failure retries without a second STOP and Stop restores origin", async (tv, playback, catalog) => {
    await startEpisode(tv, playback, catalog);
    catalog.watchOverrides.set("episode:s1e12", { versions: "malformed" });
    await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
    await tv.page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    assert.equal(await tv.page.locator('[data-focus="play-next"]:visible').count(), 0);
    catalog.watchOverrides.delete("episode:s1e12");
    await tv.remote(37);
    assert.equal(await tv.focused(), "settings-retry");
    await tv.remote(13);
    await tv.page.locator('[data-focus="play-next"]').and(tv.page.getByRole("button", { name: "Next episode", exact: true })).waitFor();
    assert.equal(tv.fake.requests.filter(r => r.method === "DELETE" && r.path.startsWith("/playback/")).length, 1);
    await tv.remote(413);
    await tv.page.locator('[data-view="home"]').waitFor();
    assert.equal(await tv.focused(), "episode:s1e12");
}, true);

for (const titleArt of [true, false]) {
    appTest(`Up Next heads with the show's ${titleArt ? "logo" : "name when the profile hides title art"}`, async (tv, playback, catalog) => {
        new FakeSettings(tv.fake).profile().set(TITLE_ART_KEY as SettingsKey, titleArt);
        let logoReads = 0;
        await tv.page.route("**/show-logo.svg", route => { logoReads++; return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="400" height="100"/></svg>' }); });
        const route = catalog.route.bind(catalog);
        catalog.route = (...args: Parameters<typeof route>) => {
            const reply = route(...args);
            return reply !== undefined && args[1].split("?")[0] === `/catalog/items/${encodeURIComponent("series:s1")}` ? { ...reply, body: { ...reply.body as Record<string, unknown>, logo_url: "/art/show-logo.svg" } } : reply;
        };
        await startEpisode(tv, playback, catalog);
        await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
        await tv.page.locator('[data-focus="play-next"]').and(tv.page.getByRole("button", { name: "Next episode", exact: true })).waitFor();
        await settleUpNextLookup(tv);
        const heading = tv.page.locator(".player-next-series");
        if (titleArt) await heading.locator(".player-next-logo").waitFor();
        else assert.equal(await heading.innerText(), "Harbor Lights");
        assert.equal(await heading.locator(".player-next-logo").count(), titleArt ? 1 : 0);
        assert.equal(logoReads > 0, titleArt, "the logo is asked for only when the profile shows title art");
    }, true);
}

appTest("the final episode has a focusable Back action and no cross-title start", async (tv, playback, catalog) => {
    await startEpisode(tv, playback, catalog, "episode:s1e23");
    await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
    // silo-apple 199deab1: a series end names what finished and leaves On Deck for the viewer to pick; nothing is offered as next.
    await tv.page.locator(".player-next-up .player-title", { hasText: "You've finished" }).waitFor();
    assert.match(await tv.page.locator(".player-next-up .player-title").innerText(), /^You've finished /);
    assert.equal(await tv.focused(), "back");
    assert.equal(await tv.page.locator('[data-focus="keep-watching"]').isHidden(), true);
    assert.equal(await tv.page.locator(".player-alert-notice").isHidden(), true);
    assert.equal(await tv.page.locator('[data-focus="play-next"]:visible').count(), 0);
    await tv.remote(40);
    assert.equal(await tv.focused(), "deck:movie:m0001");
    assert.equal(tv.fake.requests.filter(r => r.method === "DELETE").length, 1);
    await tv.remote(413);
    await tv.page.locator('[data-view="home"]').waitFor();
    assert.equal(await tv.focused(), "episode:s1e23");
    assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").length, 1);
}, true);

for (const [action, landing] of [
    ["five taps", "before debounce"], ["five taps", "after debounce"], ["Back", "after debounce"],
    ["reverse", "before last tap"], ["reverse", "before debounce"], ["reverse", "after debounce"],
] as const) {
    appTest(`picture skips survive a seek reload: ${action}, first jump lands ${landing}`, async (tv, playback) => {
        await signIn(tv);
        const plan = (at: number) => ({ delivery: "server_remux_hls",
            timeline: { can_seek_anywhere: false, source_start_seconds: at, stream_origin_seconds: at, timeline_offset_seconds: at, player_start_seconds: 0 } });
        playback.next.push(plan(100), plan(110), plan(150));
        await tv.page.locator('.skyline-continue[data-focus="movie:m0001"]').focus();
        await tv.remote(415);
        await prepare(tv);
        await pauseTvClock(tv);
        await tv.remote(10009);
        const targets = () => tv.fake.requests.filter(r => r.path.endsWith("/replan")).map(r => r.body?.position_seconds);
        await tv.remote(39);
        await tv.remote(39);
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.pendingPrepares === 1), "first skip reload");
        if (landing === "before last tap") await prepare(tv);
        if (action === "Back") await tv.remote(10009);
        else if (action === "reverse") await tv.remote(37);
        else for (let i = 0; i < 3; i++) await tv.remote(39);
        assert.deepEqual(targets(), [110]);
        if (landing === "before debounce") await prepare(tv);
        await tv.jump(349);
        assert.deepEqual(targets(), [110]);
        await tv.jump(1);
        if (landing === "after debounce") await tv.page.evaluate(() => window.appHarness.avplay.finishPrepare());
        if (action !== "five taps") {
            await tv.jump(1000);
            assert.deepEqual(targets(), [110]);
            assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PLAYING");
        } else {
            await tv.eventually(async () => targets().length === 2, "the remaining four taps seek together");
            assert.deepEqual(targets(), [110, 150]);
            await prepare(tv);
            assert.equal(await tv.page.locator(".player-bar").getAttribute("aria-valuenow"), "150");
            assert.equal(await tv.focused(), "player");
        }
    });
}

appTest("saved server profile 15/45 reaches the composed controller and every remote seek surface", async (tv, playback) => {
    const settings = new FakeSettings(tv.fake);
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="playback"]').click();
    // The skip rows appear only after the settings contract loads. Counting immediately reads the empty pane.
    await tv.page.locator('[data-focus="seek-back"]').waitFor();
    await tv.page.locator('[data-focus="seek-forward"]').waitFor();
    assert.equal(await tv.page.locator('[data-focus="seek-back"], [data-focus="seek-forward"]').count(), 2);
    await tv.page.locator('[data-focus="seek-back"]').click();
    await tv.page.getByRole('radio', { name: '15 seconds', exact: true }).click();
    await tv.eventually(async () => settings.profile().get(SEEK_BACK_KEY) === 15, 'back interval saved');
    await tv.page.getByRole('dialog').waitFor({ state: 'detached' });
    await tv.page.locator('[data-focus="seek-forward"]').click();
    await tv.page.getByRole('radio', { name: '45 seconds', exact: true }).click();
    await tv.eventually(async () => settings.profile().get(SEEK_FORWARD_KEY) === 45, 'forward interval saved');
    await tv.page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(settings.profile().get(SEEK_BACK_KEY), 15);
    assert.equal(settings.profile().get(SEEK_FORWARD_KEY), 45);
    await tv.remote(10009);
    assert.equal(await tv.focused(), "playback");
    await tv.remote(10009);
    await tv.page.locator('.settings').waitFor({ state: 'detached' });
    playback.next.push({ durationSeconds: 200, timeline: { source_start_seconds: 100, player_start_seconds: 100, timeline_offset_seconds: 0 } });
    await tv.page.locator('.skyline-continue[data-focus="movie:m0001"]').focus();
    await tv.remote(415);
    await prepare(tv);
    assert.equal(await tv.page.locator('[data-view^="item:"]').count(), 0);
    // Keep the debounce from committing between remote inputs on a slow host.
    await tv.page.clock.pauseAt(await tv.page.evaluate(() => Date.now() + 1000));
    const position = () => tv.page.getByRole("slider").getAttribute("aria-valuenow");
    assert.equal(await tv.page.getByRole("button", { name: "Back 15 seconds", exact: true }).count(), 0);
    assert.equal(await tv.page.getByRole("button", { name: "Forward 45 seconds", exact: true }).count(), 0);
    await tv.remote(38);
    await tv.remote(37);
    assert.equal(await position(), "85");
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.calls.at(-1)), "seekTo 85000");
    await tv.remote(39);
    assert.equal(await position(), "130");
    await tv.remote(10009);
    assert.equal(await position(), "85", "Back drops only the second skip");
    await tv.page.evaluate(() => { window.appHarness.avplay.finishSeek(); window.appHarness.avplay.tick(100000); });
    await tv.jump(350);
    assert.equal(await position(), "100");
    await tv.remote(39);
    assert.equal(await position(), "145");
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.calls.slice(-1)[0]), "seekTo 145000");
    await tv.page.evaluate(() => { window.appHarness.avplay.finishSeek(); window.appHarness.avplay.tick(100000); });
    await tv.remote(412);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.calls.slice(-1)[0]), "seekTo 85000");
    await tv.page.evaluate(() => { window.appHarness.avplay.finishSeek(); window.appHarness.avplay.tick(100000); });
    await tv.remote(417);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.calls.slice(-1)[0]), "seekTo 145000");
    await tv.page.evaluate(() => window.appHarness.avplay.finishSeek());
    await leavePlayer(tv);
    await tv.page.locator('[data-view="home"]').waitFor();
    assert.equal(await tv.focused(), "movie:m0001");
    assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").length, 1);
});

/** A server that, like the real one, repeats its command until the TV answers it. */
function remoteServer(tv: Tv): { deliver(command: Record<string, unknown> | undefined): void; readonly responses: readonly Record<string, unknown>[]; result(id: string): unknown } {
    tv.fake.remoteDevicesEnabled = true;
    let revision = 1;
    let pending: Record<string, unknown> | undefined;
    const responses: Record<string, unknown>[] = [];
    const deliver = (command: Record<string, unknown> | undefined): void => { pending = command; revision++; };
    const result = (id: string): unknown => responses.find(response => response.command_id === id)?.result;
    tv.fake.extraRoutes.unshift((method, path, _headers, body) => {
        if (method !== "POST" || (path !== "/playback/remote/sync" && path !== "/playback/remote/responses")) return undefined;
        if (path === "/playback/remote/responses" && body !== undefined) {
            responses.push(body);
            if (body.command_id === pending?.id) deliver(undefined);
        }
        // Like the server, repeat a command until the TV answers it.
        return { status: 200, body: { self_id: "augur", revision, server_ms: 10_000 + revision, devices: [], groups: [], commands: pending === undefined ? [] : [pending], operations: [] } };
    });
    return { deliver, responses, result };
}

appTest("a remote launch starts the requested file and yield returns to Home with focus", async (tv, playback) => {
    const { deliver, responses, result } = remoteServer(tv);
    await signIn(tv);
    deliver({
        id: "remote-start-1", operation_id: "remote-operation-1", operation_action: "launch", action: "start",
        playback_attempt_id: "remote-attempt", content_id: "movie:m0001", file_id: "42", position: 30, paused: true,
        audio_track_id: "file:42:audio:0", subtitle_track_id: "file:42:subtitle:1", expires_at_ms: 100_000,
    });
    await tv.eventually(async () => tv.fake.requests.some(request => request.path === "/playback/start"), "remote launch start");
    const start = tv.fake.requests.find(request => request.path === "/playback/start");
    assert.equal(start?.body?.file_id, "42");
    assert.equal(start?.body?.playback_attempt_id, "remote-attempt");
    assert.equal(start?.body?.allow_alternate_versions, false);
    assert.equal(start?.body?.start_position, 30);
    assert.equal(start?.body?.audio_track_id, "file:42:audio:0");
    assert.equal(start?.body?.subtitle_track_id, "file:42:subtitle:1");
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.pendingPrepares > 0), "AVPlay preparation");
    await tv.page.evaluate(() => {
        const avplay = window.appHarness.avplay;
        avplay.finishPrepare();
        if (avplay.calls[avplay.calls.length - 1]?.startsWith("seekTo") === true) avplay.finishSeek();
    });
    await tv.eventually(async () => result("remote-start-1") === "started", "remote launch response");
    assert.notEqual(await tv.page.evaluate(() => window.appHarness.avplay.state), "PLAYING", "a paused start stays paused");
    await tv.page.evaluate(() => window.appHarness.avplay.tick(32_000));
    deliver({
        id: "remote-yield-1", operation_id: "remote-operation-2", operation_action: "move", action: "yield",
        session_id: [...playback.sessions.keys()][0], expires_at_ms: 100_000,
    });
    await tv.eventually(async () => result("remote-yield-1") === "ended", "remote yield response");
    assert.equal(responses.length, 2, "each command is answered once");
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    try {
        await tv.eventually(async () => await tv.focused() === "movie:m0001", "Home focus after remote yield");
    } catch (error) {
        throw new Error(`${error}; screen=${await tv.screen()}; focused=${await tv.focused()}; player=${await tv.page.locator('[data-screen="player"]').count()}; active=${JSON.stringify(await tv.page.evaluate(() => ({ tag: document.activeElement?.tagName, focus: document.activeElement?.getAttribute("data-focus") })))}; responses=${JSON.stringify(responses)}`);
    }
    assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
    const sessionId = [...playback.sessions.keys()][0];
    assert.ok(sessionId);
    assert.ok(playback.session(sessionId).receipt);
    const stop = tv.fake.requests.find(request => request.method === "DELETE" && request.path === "/playback/" + sessionId);
    assert.equal(stop?.body?.position, 32);
});

appTest("a phone is turned away while the viewer has a panel open, and not once it closes", async tv => {
    const remote = remoteServer(tv);
    let offers = 0;
    const offered = async (): Promise<unknown> => {
        const id = `offer-${++offers}`;
        remote.deliver({ id, operation_id: `operation-${offers}`, operation_action: "launch", action: "offer", content_id: "movie:m0001", file_id: "42", expires_at_ms: 100_000 });
        await tv.eventually(async () => remote.result(id) !== undefined, "answer to an offer");
        return remote.result(id);
    };
    await signIn(tv);
    assert.equal(await offered(), "ready");
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().click();
    await tv.page.locator('[data-focus="more"]').click();
    await tv.page.getByRole("dialog", { name: "More", exact: true }).waitFor();
    assert.equal(await offered(), "failed", "the More panel of Details");
    await tv.remote(10009);
    await tv.page.getByRole("dialog", { name: "More", exact: true }).waitFor({ state: "detached" });
    assert.equal(await offered(), "ready");
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    await tv.page.locator('.skyline-roots [data-focus="movies"]').click();
    await selectLibraryMode(tv, "Browse");
    await tv.page.locator('.browse-controls [data-focus="sort"]').click();
    await tv.page.locator('[data-focus="sort:year"]').waitFor();
    assert.equal(await offered(), "failed", "the Sort panel of a library");
    assert.equal(tv.fake.requests.some(request => request.path === "/playback/start"), false);
});

// The Settings choice reaches the player only through startPlayback's threshold callback in src/app.ts. Without it the
// controller falls back to 3, so the second episode would count down and start the third on its own.
appTest("a Still watching prompt saved in Settings gates Auto-play after that many unattended episodes", async (tv, playback, catalog) => {
    const settings = new FakeSettings(tv.fake);
    settings.remainingRows = true;
    settings.overrides.set("playback.auto_play_next", true);
    for (const [id, file] of [["episode:s1e12", "42"], ["episode:s1e13", "43"], ["episode:s1e14", "42"]] as const) {
        catalog.fileIds.set(id, file);
        playback.items.set(id, [file]);
    }
    catalog.households.get("p-owner")?.sections[0]?.items.push("episode:s1e12");
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="playback"]').click();
    await tv.page.locator('[data-focus="still-watching"]').click();
    await tv.page.locator('[data-focus="still-watching:1"]').click();
    await tv.page.locator('[data-focus="still-watching"] .settings-row-value', { hasText: "1 episode" }).waitFor();
    await tv.remote(10009);
    assert.equal(await tv.focused(), "playback");
    await tv.remote(10009);
    await tv.page.locator(".settings").waitFor({ state: "detached" });

    const starts = (): number => tv.fake.requests.filter(r => r.path === "/playback/start").length;
    const countdown = tv.page.locator(".player-countdown");
    await tv.page.locator('.skyline-continue[data-focus="episode:s1e12"]').first().focus();
    await tv.remote(415);
    await prepare(tv);
    await settleUpNextLookup(tv);
    // Unattended advance 1: the first episode ends and Auto-play counts down into the next.
    await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
    await tv.page.locator('[data-focus="play-next"]').and(tv.page.getByRole("button", { name: "Next episode", exact: true })).waitFor();
    await countdown.waitFor({ state: "visible" });
    await tv.jump(10000);
    await prepare(tv);
    assert.equal(starts(), 2, "the countdown started the next episode with no key pressed");
    assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").at(-1)?.body?.file_id, "43");
    await settleUpNextLookup(tv);

    // One unattended advance reached the saved threshold of 1: Up Next waits for the viewer.
    await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
    await tv.page.locator('[data-focus="play-next"]').and(tv.page.getByRole("button", { name: "Next episode", exact: true })).waitFor();
    await tv.eventually(async () => tv.pendingReplies === 0, "EOF reads settled");
    assert.equal(await countdown.isHidden(), true, "the saved threshold gates the countdown");
    await tv.jump(15000);
    assert.equal(await countdown.isHidden(), true);
    assert.equal(starts(), 2, "nothing plays until the viewer chooses");
}, true);

appTest("the composed app signs in, selects a profile, plays and returns to the same title", async (tv, playback) => {
    await signIn(tv);
    await startMovie(tv);
    assert.equal(await tv.page.locator(".browse").isVisible(), false);
    assert.equal(await tv.page.locator("object.player-video").count(), 1);
    await tv.remote(38);
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PAUSED");
    // Select on the timeline enters scrub, so the first Back cancels it.
    await tv.remote(10009);
    assert.equal(await tv.page.locator('[data-screen="player"]').count(), 1);
    assert.equal(await tv.focused(), "position");
    await tv.remote(10009);
    assert.equal(await tv.focused(), "player");
    assert.equal(await tv.page.locator(".player-paused").isVisible(), true);
    // Back starts STOP and the Details refresh together. The fake snapshots progress before holding a reply.
    assert.equal(playback.sessions.size, 1);
    const [sessionId] = playback.sessions.keys();
    const stops = await trackReplyBodies(tv, `/playback/${sessionId}`, 200);
    let saved: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { saved = resolve; });
    await tv.page.route("**/api/v2/catalog/items/movie%3Am0001?**", async route => {
        await gate;
        await route.fallback();
    }, { times: 1 });
    const refresh = tv.fake.hold("/catalog/items/movie%3Am0001");
    try {
        await tv.remote(10009);
        await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
        await tv.eventually(async () => await stops() === 1, "final stop receipt consumed");
        saved();
        await tv.eventually(async () => tv.fake.heldReplies === 1, "playback return refresh pending");
        assert.equal(await tv.focused(), "start-over");
    } finally { saved(); refresh.release(); }
    await tv.page.locator('[data-focus="play"]').waitFor();
    assert.equal(await tv.focused(), "play", "Play takes focus when the new position removes Start Over");
    assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "NONE");
    await tv.eventually(async () => [...playback.sessions.values()].every((session) => session.receipt !== undefined), "final stop receipt");
}, true);

const movieItem = "/catalog/items/movie%3Am0001";
const movieReads = (tv: Tv) => detailReads(tv).filter(id => id === "movie:m0001");
const collectionReads = (tv: Tv) => detailReads(tv).filter(id => id === "movie:m0001/collections");

function delayedStopTest(name: string, check: (tv: Tv, catalog: FakeCatalog, playback: FakePlayback, finishStop: () => Promise<void>) => Promise<void>): void {
    appTest(name, async (tv, playback, catalog) => {
        await tv.page.route("**/api/v2/recommendations/similar/movie%3Am0001**", route => route.fulfill({
            json: { items: [{ content_id: "movie:m0002", type: "movie", title: "Movie 0002" }] },
        }));
        await signIn(tv);
        await startMovie(tv);
        assert.equal(playback.sessions.size, 1);
        const [id] = playback.sessions.keys();
        const path = `/playback/${id}`;
        const stop = tv.fake.hold(path);
        const saved = await trackReplyBodies(tv, path, 200);
        // The player also reads the movie. Only Details asks for Collections after applying the reply.
        const before = collectionReads(tv).length;
        catalog.persistStops = false;
        try {
            await leavePlayer(tv);
            await tv.eventually(async () => collectionReads(tv).length === before + 1 && tv.fake.heldReplies === 1, "Details restored before Stop");
            await tv.page.getByRole("button", { name: "Resume 20:00", exact: true }).waitFor();
            await check(tv, catalog, playback, async () => {
                stop.release();
                await tv.eventually(async () => await saved() === 1, "Stop receipt consumed");
                await afterPaint(tv);
            });
        } finally { stop.release(); }
    }, true);
}

delayedStopTest("a delayed Stop invalidates a retained Details route after navigating away", async (tv, catalog, playback, finishStop) => {
    await tv.page.locator('[data-detail-section="related"] [data-focus="movie:m0002"]').click();
    await tv.page.locator('[data-view="item:movie:m0002"] [data-focus="more"]').focus();
    const before = movieReads(tv).length;
    catalog.progress.delete("movie:m0001");
    await finishStop();
    assert.ok([...playback.sessions.values()][0]?.receipt);
    assert.equal(movieReads(tv).length, before);
    assert.equal(await tv.focused(), "more");
    await tv.remote(10009);
    await tv.page.locator('[data-view="item:movie:m0001"] [data-focus="play"]').waitFor();
    assert.equal(movieReads(tv).length, before + 1);
    assert.equal(await tv.page.locator('[data-focus="resume"], [data-focus="start-over"]').count(), 0);
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    await tv.page.locator('.browse-card:not(.skyline-continue)[data-focus="movie:m0001"]').first().click();
    await tv.page.locator('[data-view="item:movie:m0001"] [data-focus="play"]').waitFor();
    assert.equal(await tv.page.locator('[data-focus="resume"], [data-focus="start-over"]').count(), 0);
});

delayedStopTest("a late Stop drops the old movie snapshot without refreshing another title", async (tv, catalog, _playback, finishStop) => {
    await tv.remote(10009);
    await tv.page.locator('.browse-card[data-focus="movie:m0002"]').first().click();
    await tv.page.locator('[data-view="item:movie:m0002"] [data-focus="more"]').focus();
    await tv.eventually(async () => detailReads(tv).includes("movie:m0002/collections"), "second movie's collections");
    const before = detailReads(tv);
    catalog.progress.delete("movie:m0001");
    await finishStop();
    assert.equal(await tv.focused(), "more");
    assert.deepEqual(detailReads(tv), before);
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    await homeDetailsRead(tv);
    const fresh = tv.fake.hold(movieItem);
    try {
        await tv.page.locator('.browse-card:not(.skyline-continue)[data-focus="movie:m0001"]').first().click();
        await tv.eventually(async () => tv.fake.heldReplies === 1, "fresh visit pending");
        assert.equal(await tv.page.locator('[data-focus="resume"], [data-focus="start-over"]').count(), 0);
    } finally { fresh.release(); }
    await tv.page.locator('[data-focus="play"]').waitFor();
});

appTest("a late Stop supersedes the first read of a reopened movie", async (tv, playback, catalog) => {
    await signIn(tv);
    await startMovie(tv);
    const [id] = playback.sessions.keys();
    const path = `/playback/${id}`;
    const saved = await trackReplyBodies(tv, path, 200);
    const stop = tv.fake.hold(path);
    catalog.persistStops = false;
    const first = tv.fake.hold(movieItem);
    try {
        await leavePlayer(tv);
        await tv.eventually(async () => tv.fake.heldReplies === 2, "Stop and initial return read pending");
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        first.release();
        await homeDetailsRead(tv);
        await tv.eventually(async () => tv.pendingReplies === 1, "only Stop still pending");
        const before = movieReads(tv).length;
        const reopened = tv.fake.hold(movieItem);
        try {
            await tv.page.locator('.browse-card:not(.skyline-continue)[data-focus="movie:m0001"]').first().click();
            await tv.eventually(async () => tv.fake.heldReplies === 2, "reopened movie read pending");
            assert.equal(await tv.page.locator('[data-focus="resume"]').count(), 0);
            catalog.progress.delete("movie:m0001");
            stop.release();
            await tv.eventually(async () => await saved() === 1, "Stop saved during the new visit");
            await tv.eventually(async () => movieReads(tv).length === before + 2, "one fresh read supersedes the stale one");
            await tv.page.locator('[data-focus="play"]').waitFor();
        } finally { reopened.release(); }
        await tv.eventually(async () => tv.pendingReplies === 0, "reopened movie settled");
        await afterPaint(tv);
        assert.equal(movieReads(tv).length, before + 2);
        assert.equal(await tv.focused(), "play");
        assert.equal(await tv.page.locator('[data-focus="resume"], [data-focus="start-over"]').count(), 0);
    } finally { first.release(); stop.release(); }
}, true);

delayedStopTest("a late Stop recovers after both Details attempts receive 503", async (tv, catalog, _playback, finishStop) => {
    catalog.progress.delete("movie:m0001");
    const before = movieReads(tv).length;
    const unavailable = await trackReplyBodies(tv, movieItem, 503);
    const failure = problem(503, "temporarily_unavailable", "Try later");
    catalog.failNext(movieItem, failure, failure);
    await tv.page.locator('[data-focus="more"]').focus();
    await finishStop();
    await tv.eventually(async () => await unavailable() === 2, "both safe GET attempts exhausted");
    await tv.page.locator(".browse-error").waitFor();
    await pauseTvClock(tv);
    assert.equal(movieReads(tv).length, before + 2);
    await tv.jump(15000);
    await tv.page.clock.runFor(50);
    await tv.eventually(async () => movieReads(tv).length === before + 3, "one recovery read");
    await tv.page.locator('[data-focus="play"]').waitFor();
    assert.equal(await tv.focused(), "more");
    assert.equal(await tv.page.locator(".browse-error").count(), 0);
    assert.equal(movieReads(tv).length, before + 3);
});

delayedStopTest("a late Stop stops retrying after a second unavailable Details read", async (tv, catalog, _playback, finishStop) => {
    const before = movieReads(tv).length;
    const unavailable = await trackReplyBodies(tv, movieItem, 503);
    const failure = problem(503, "temporarily_unavailable", "Try later");
    catalog.failNext(movieItem, failure, failure, failure, failure);
    await finishStop();
    await tv.eventually(async () => await unavailable() === 2, "first read failed");
    await tv.page.locator(".browse-error").waitFor();
    await pauseTvClock(tv);
    await tv.jump(15000);
    await tv.eventually(async () => await unavailable() === 3, "one recovery read");
    await tv.jump(1000);
    await tv.eventually(async () => await unavailable() === 4, "transport retry exhausted");
    await tv.jump(30000);
    await tv.page.clock.runFor(50);
    assert.equal(movieReads(tv).length, before + 4);
});

delayedStopTest("a late Stop does not retry a rate-limited Details refresh", async (tv, catalog, _playback, finishStop) => {
    const before = movieReads(tv).length;
    const limited = await trackReplyBodies(tv, movieItem, 429);
    catalog.failNext(movieItem, problem(429, "rate_limited", "Try later", { "Retry-After": "60" }));
    await finishStop();
    await tv.eventually(async () => await limited() === 1, "rate limit received");
    await pauseTvClock(tv);
    await tv.jump(15000);
    await tv.page.clock.runFor(50);
    assert.equal(movieReads(tv).length, before + 1);
});

appTest("a late Stop respects a rate limit on the first return read", async (tv, playback, catalog) => {
    await signIn(tv);
    await startMovie(tv);
    const [id] = playback.sessions.keys();
    const path = `/playback/${id}`;
    const stop = tv.fake.hold(path);
    const saved = await trackReplyBodies(tv, path, 200);
    const limited = await trackReplyBodies(tv, movieItem, 429);
    catalog.failNext(movieItem, problem(429, "rate_limited", "Try later", { "Retry-After": "60" }));
    try {
        await leavePlayer(tv);
        await tv.eventually(async () => await limited() === 1 && tv.fake.heldReplies === 1, "return rate limited before Stop");
        const before = movieReads(tv).length;
        stop.release();
        await tv.eventually(async () => await saved() === 1, "Stop saved after rate limit");
        await afterPaint(tv);
        assert.equal(movieReads(tv).length, before);
        await pauseTvClock(tv);
        await tv.jump(15000);
        await tv.page.clock.runFor(50);
        assert.equal(movieReads(tv).length, before);
    } finally { stop.release(); }
}, true);

for (const editing of ["before", "during"]) delayedStopTest(`a late Stop keeps a rating draft opened ${editing} the refresh`, async (tv, catalog, _playback, finishStop) => {
    catalog.progress.delete("movie:m0001");
    const before = movieReads(tv).length;
    const held = editing === "during" ? tv.fake.hold(movieItem) : undefined;
    const rating = tv.page.locator('[data-focus="rating"]');
    try {
        if (held) {
            await finishStop();
            await tv.eventually(async () => tv.fake.heldReplies === 1, "Stop refresh held");
        }
        await rating.focus();
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await rating.getAttribute("aria-valuenow") === "3", "rating editor opened");
        await tv.remote(39);
        await tv.eventually(async () => await rating.getAttribute("aria-valuenow") === "3.5", "half-star draft");
        if (held) held.release();
        else await finishStop();
        await tv.eventually(async () => tv.pendingReplies === 0, "rating draft still active");
        await afterPaint(tv);
        assert.equal(await rating.getAttribute("aria-valuenow"), "3.5");
        assert.equal(movieReads(tv).length, before + (held ? 1 : 0));
        await tv.remote(10009);
        await tv.page.locator('[data-focus="play"]').waitFor();
        assert.equal(await tv.focused(), "rating");
        assert.equal(movieReads(tv).length, before + (held ? 2 : 1));
        assert.equal(tv.fake.requests.filter(r => r.path.startsWith("/ratings/")).length, 0);
    } finally { held?.release(); }
});

delayedStopTest("a late Stop refreshes populated Related titles once", async (tv, catalog, _playback, finishStop) => {
    await tv.page.locator('[data-detail-section="related"] [data-focus="movie:m0002"]').waitFor();
    let reads = 0;
    tv.page.on("request", request => {
        if (new URL(request.url()).pathname === "/api/v2/recommendations/similar/movie%3Am0001") reads++;
    });
    const consumed = await trackReplyBodies(tv, "/recommendations/similar/movie%3Am0001", 200);
    catalog.progress.delete("movie:m0001");
    await finishStop();
    await tv.page.locator('[data-focus="play"]').waitFor();
    await tv.eventually(async () => await consumed() > 0, "Related titles refreshed");
    await afterPaint(tv);
    assert.equal(reads, 1);
});

delayedStopTest("a late Stop still refreshes after backing out of a second start before a session exists", async (tv, catalog, playback, finishStop) => {
    const pending = tv.fake.hold("/playback/capabilities");
    const before = collectionReads(tv).length;
    try {
        await tv.page.locator('[data-focus="start-over"]').click();
        await tv.eventually(async () => tv.fake.heldReplies === 2, "new player checking capabilities");
        await tv.remote(10009);
        await tv.eventually(async () => collectionReads(tv).length === before + 1, "returned from cancelled start");
        assert.equal(playback.sessions.size, 1);
        catalog.progress.delete("movie:m0001");
        await finishStop();
        await tv.eventually(async () => collectionReads(tv).length === before + 2, "only saved session refreshed");
        assert.equal(await tv.focused(), "play");
        assert.equal(await tv.page.locator('[data-focus="resume"]').count(), 0);
    } finally { pending.release(); }
});

delayedStopTest("a late Stop during playback of a different movie leaves that player alone", async (tv, catalog, playback, finishStop) => {
    catalog.fileIds.set("movie:m0002", "43");
    playback.items.set("movie:m0002", ["43"]);
    await tv.remote(10009);
    await startMovie(tv, "movie:m0002");
    const before = movieReads(tv).length;
    catalog.progress.delete("movie:m0001");
    await finishStop();
    assert.equal(movieReads(tv).length, before);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PLAYING");
    await leavePlayer(tv);
    await tv.page.locator('[data-view="item:movie:m0002"]').waitFor();
    await tv.remote(10009);
    await tv.page.locator('.browse-card:not(.skyline-continue)[data-focus="movie:m0001"]').first().click();
    await tv.page.locator('[data-focus="play"]').waitFor();
    assert.equal(await tv.page.locator('[data-focus="resume"], [data-focus="start-over"]').count(), 0);
});

delayedStopTest("a late Stop waits for More to close and cannot retry a refused movie", async (tv, catalog, _playback, finishStop) => {
    const before = movieReads(tv).length;
    await tv.page.locator('[data-focus="more"]').click();
    await tv.page.locator(".details-more-popover").waitFor();
    catalog.failNext(movieItem, problem(403, "forbidden", "Access removed"));
    await finishStop();
    assert.equal(await tv.page.locator(".details-more-popover").isVisible(), true);
    assert.equal(movieReads(tv).length, before);
    await tv.remote(10009);
    await tv.page.locator(".details-failure").waitFor();
    assert.equal(await tv.focused(), "go-back");
    await pauseTvClock(tv);
    await tv.jump(15000);
    await tv.page.clock.runFor(50);
    assert.equal(await tv.focused(), "go-back");
    assert.equal(movieReads(tv).length, before + 1);
});

delayedStopTest("a failed Stop leaves Details usable and a previous playback's receipt cannot refresh it", async (tv, _catalog, playback, finishStop) => {
    const playerReads = await trackReplyBodies(tv, movieItem, 200);
    await tv.page.locator('[data-focus="start-over"]').click();
    await prepare(tv);
    await tv.eventually(async () => await playerReads() === 1, "second player's movie metadata");
    assert.equal(playback.sessions.size, 2);
    const [, second] = playback.sessions.keys();
    const path = `/playback/${second}`;
    const refused = await trackReplyBodies(tv, path, 400);
    tv.fake.script(path, problem(400, "invalid_request", "Stop rejected"));
    const before = detailReads(tv).length;
    await leavePlayer(tv);
    await tv.eventually(async () => detailReads(tv).slice(before).includes("movie:m0001/collections") && await refused() === 1, "second return and refusal");
    await tv.page.locator('[data-focus="more"]').focus();
    await finishStop();
    assert.deepEqual(detailReads(tv).slice(before), ["movie:m0001", "movie:m0001/collections"]);
    assert.equal(await tv.focused(), "more");
    assert.equal(await tv.page.getByRole("alert").count(), 0);
});

appTest("Home Continue uses the existing app player owner once and returns without replaying", async (tv, playback) => {
    await signIn(tv);
    const detail = tv.fake.hold("/catalog/items/movie%3Am0001", true);
    await tv.page.locator('.skyline-continue[data-focus="movie:m0001"]').focus();
    await tv.remote(415);
    await tv.page.locator('[data-view="resume:loading"]').waitFor();
    const loading = tv.page.locator('[data-view="resume:loading"] .browse-loading');
    const wordmark = loading.locator("img.auger-loading-wordmark");
    await wordmark.waitFor({ state: "visible" });
    assert.equal(await wordmark.getAttribute("src"), "img/auger-wordmark.png");
    await tv.eventually(async () => await wordmark.evaluate(node => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0), "resume loading wordmark decoded");
    assert.equal(await loading.locator(".marquee-spinner").isVisible(), true);
    assert.equal(await tv.page.locator('[data-view^="item:"]').count(), 0);
    detail.release();
    await prepare(tv);
    assert.equal(playback.sessions.size, 1);
    const starts = tv.fake.requests.filter(request => request.path === "/playback/start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0]?.method, "POST");
    assert.equal(starts[0]?.body?.file_id, "42");
    assert.equal(starts[0]?.body?.start_position, 1200);
    assert.equal(starts[0]?.headers["x-profile-id"], "p-owner");
    await leavePlayer(tv);
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    assert.equal(await tv.focused(), "movie:m0001");
    assert.equal(tv.fake.requests.filter(request => request.path === "/playback/start").length, 1);
});

/** Apple's tvOS `TVPlayerErrorCard`: a centred card, its heading, a 52pt siloWarning mark, siloBody at white 0.65, secondary pills. */
function readPlaybackFailure(): {
    titleText: string;
    message: string;
    focused: string;
    cardWidth: number;
    cardCentre: [number, number];
    playerCentre: [number, number];
    markWidth: number;
    markHeight: number;
    markColor: string;
    copySize: string;
    copyWeight: string;
    copyColor: string;
    copyAlign: string;
    belowMark: number;
    belowTitle: number;
    belowCopy: number;
    direction: string;
    gap: string;
    retryHidden: boolean;
    retryText: string;
    backText: string;
    retry: { minWidth: string; size: string; weight: string; background: string; color: string; radius: string; height: string; layoutHeight: number | null; transform: string; shadow: string };
    back: { minWidth: string; size: string; weight: string; background: string; color: string; radius: string; height: string; layoutHeight: number | null; transform: string; shadow: string };
    rowGap: number | null;
    rowCenter: number;
} | null {
    const player = document.querySelector(".player");
    const wall = document.querySelector(".player-error-wall");
    if (!(player instanceof HTMLElement) || !(wall instanceof HTMLElement)) return null;
    const card = wall.querySelector(".player-error-card");
    const title = wall.querySelector(".player-title");
    const mark = wall.querySelector(".player-error-mark");
    const copy = wall.querySelector(".player-error-text");
    const actions = wall.querySelector(".player-error-actions");
    const retry = wall.querySelector('[data-focus="settings-retry"]');
    const back = wall.querySelector('[data-focus="back"]');
    if (!(card instanceof HTMLElement) || !(title instanceof HTMLElement) || !(mark instanceof HTMLElement) || !(copy instanceof HTMLElement) || !(actions instanceof HTMLElement) || !(retry instanceof HTMLButtonElement) || !(back instanceof HTMLButtonElement)) return null;
    if (!player.isConnected || !wall.isConnected || !mark.isConnected || !copy.isConnected) return null;
    const button = (node: HTMLButtonElement) => {
        const style = getComputedStyle(node);
        return {
            minWidth: style.minWidth,
            size: style.fontSize,
            weight: style.fontWeight,
            background: style.backgroundColor,
            color: style.color,
            radius: style.borderRadius,
            height: style.height,
            layoutHeight: node.hidden ? null : node.offsetHeight,
            transform: style.transform,
            shadow: style.boxShadow,
        };
    };
    const centre = (box: DOMRect): [number, number] => [Math.round((box.left + box.right) / 2), Math.round((box.top + box.bottom) / 2)];
    const playerBox = player.getBoundingClientRect();
    const cardBox = card.getBoundingClientRect();
    const titleBox = title.getBoundingClientRect();
    const markBox = mark.getBoundingClientRect();
    const copyBox = copy.getBoundingClientRect();
    const actionBox = actions.getBoundingClientRect();
    const copyStyle = getComputedStyle(copy);
    const actionStyle = getComputedStyle(actions);
    const markStyle = getComputedStyle(mark);
    return {
        titleText: title.getClientRects().length > 0 ? title.textContent ?? "" : "",
        message: copy.textContent ?? "",
        focused: document.activeElement?.getAttribute("data-focus") ?? "",
        cardWidth: cardBox.width,
        cardCentre: centre(cardBox),
        playerCentre: centre(playerBox),
        markWidth: markBox.width,
        markHeight: markBox.height,
        markColor: markStyle.color,
        copySize: copyStyle.fontSize,
        copyWeight: copyStyle.fontWeight,
        copyColor: copyStyle.color,
        copyAlign: copyStyle.textAlign,
        belowMark: titleBox.top - markBox.bottom,
        belowTitle: copyBox.top - titleBox.bottom,
        belowCopy: actionBox.top - copyBox.bottom,
        direction: actionStyle.flexDirection,
        gap: actionStyle.gap,
        retryHidden: retry.hidden === true,
        retryText: retry.textContent ?? "",
        backText: back.textContent ?? "",
        retry: button(retry),
        back: button(back),
        rowGap: retry.hidden ? null : back.offsetLeft - (retry.offsetLeft + retry.offsetWidth),
        rowCenter: centre(actionBox)[0],
    };
}

/** TVPillButtonStyle(kind: .secondary) at rest and focused (TVDetailActions.swift:794-921, silo-apple b4da090b). */
const failurePill = {
    minWidth: "200px",
    size: capped(26),
    weight: "600",
    background: "rgba(0, 0, 0, 0.52)",
    color: "rgb(255, 255, 255)",
    radius: "38px",
    height: "76px",
    layoutHeight: 76,
    transform: "none",
    shadow: "rgba(0, 0, 0, 0.18) 0px 2px 4px 0px",
};

const failurePillFocus = {
    ...failurePill,
    background: "rgb(255, 255, 255)",
    color: "rgb(0, 0, 0)",
    transform: "matrix(1.06, 0, 0, 1.06, 0, 0)",
    shadow: "rgba(0, 0, 0, 0.36) 0px 10px 20px 0px",
};

async function showPlaybackFailure(tv: Tv, playback: FakePlayback, decision: { terminal: string; retryable?: boolean }): Promise<void> {
    await signIn(tv);
    playback.next.push(decision);
    await tv.page.locator('.skyline-continue[data-focus="movie:m0001"]').focus();
    await tv.remote(415);
    await tv.page.locator(".player-error-wall").waitFor();
    await tv.page.addStyleTag({ content: ".player-error-wall, .player-error-wall * { transition: none !important; }" });
    await tv.jump(0);
}

appTest("a terminal playback failure shows tvOS's centred error card and its server sentence", async (tv, playback) => {
    await showPlaybackFailure(tv, playback, { terminal: "source_unreadable" });
    const wall = await readLive(tv, readPlaybackFailure, null, (value) => value.message.length > 0, "terminal failure wall settled");
    assert.deepEqual(wall, {
        titleText: "Can’t play this title",
        message: "Cannot play: source_unreadable",
        focused: "back",
        cardWidth: 960,
        cardCentre: wall.playerCentre,
        playerCentre: wall.playerCentre,
        markWidth: 52,
        markHeight: 52,
        markColor: "rgb(255, 193, 7)",
        copySize: capped(26),
        copyWeight: "400",
        copyColor: "rgba(255, 255, 255, 0.65)",
        copyAlign: "center",
        belowMark: 18,
        belowTitle: 18,
        belowCopy: 36,
        direction: "row",
        gap: "24px",
        retryHidden: true,
        retryText: "Retry",
        backText: "Go Back",
        retry: { ...failurePill, layoutHeight: null },
        back: failurePillFocus,
        rowGap: null,
        rowCenter: wall.playerCentre[0],
    });
});

appTest("a retryable playback failure keeps Retry focused and Back leaves without another start", async (tv, playback) => {
    await showPlaybackFailure(tv, playback, { terminal: "temporarily_unavailable", retryable: true });
    const wall = await readLive(tv, readPlaybackFailure, null, (value) => value.message.length > 0 && value.focused === "settings-retry", "retryable failure wall settled");
    assert.deepEqual(wall, {
        titleText: "Can’t play this title",
        message: "Cannot play: temporarily_unavailable",
        focused: "settings-retry",
        cardWidth: 960,
        cardCentre: wall.playerCentre,
        playerCentre: wall.playerCentre,
        markWidth: 52,
        markHeight: 52,
        markColor: "rgb(255, 193, 7)",
        copySize: capped(26),
        copyWeight: "400",
        copyColor: "rgba(255, 255, 255, 0.65)",
        copyAlign: "center",
        belowMark: 18,
        belowTitle: 18,
        belowCopy: 36,
        direction: "row",
        gap: "24px",
        retryHidden: false,
        retryText: "Retry",
        backText: "Go Back",
        retry: failurePillFocus,
        back: failurePill,
        rowGap: 24,
        rowCenter: wall.playerCentre[0],
    });
    const starts = tv.fake.requests.filter((request) => request.path === "/playback/start").length;
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    assert.equal(await tv.focused(), "movie:m0001");
    assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
    assert.equal(tv.fake.requests.filter((request) => request.path === "/playback/start").length, starts);
});

appTest("Home Continue keeps an unreadable playback source in the existing error owner without resending", async (tv, playback) => {
    await signIn(tv);
    playback.next.push({ terminal: "source_unreadable" });
    await tv.page.locator('.skyline-continue[data-focus="movie:m0001"]').focus();
    await tv.remote(415);
    await tv.page.locator('.player-error').waitFor();
    assert.equal(await tv.page.locator('[data-view^="item:"]').count(), 0);
    await tv.jump(30000);
    assert.equal(tv.fake.requests.filter(request => request.path === "/playback/start").length, 1, "a failed start never resends itself");
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    assert.equal(await tv.focused(), "movie:m0001");
    assert.equal(tv.fake.requests.filter(request => request.path === "/playback/start").length, 1);
});

appTest("completion Back replays the tail; Stop and dismissed errors restore origin without an exit dialog", async (tv, playback) => {
    await signIn(tv);
    await startMovie(tv);
    await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
    // Old movie EOF closed immediately. Apple names the finished movie over On Deck (silo-apple 199deab1), and Back replays the last ten seconds.
    await tv.page.locator(".player-next-up .player-title", { hasText: "You've finished" }).waitFor();
    assert.match(await tv.page.locator(".player-next-up .player-title").innerText(), /^You've finished /);
    assert.equal(await tv.page.locator('[data-focus="play-next"]:visible').count(), 0);
    assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").length, 1);
    assert.equal(tv.fake.requests.filter(r => r.method === "DELETE").length, 1);
    await tv.remote(10009);
    await prepare(tv);
    const starts = tv.fake.requests.filter(r => r.path === "/playback/start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1]?.body?.file_id, "42");
    assert.equal(starts[1]?.body?.start_position, 7190);
    await tv.remote(413);
    await tv.page.locator('[data-view="item:movie:m0001"] [data-focus="play"]').waitFor();
    assert.equal(await tv.focused(), "play");
    await tv.eventually(async () => [...playback.sessions.values()].every(s => s.receipt !== undefined), "both playback attempts stopped");
    assert.equal(tv.fake.requests.filter(r => r.method === "DELETE").length, 2);
    await tv.page.locator('[data-focus="play"]').click();
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.pendingPrepares > 0), "second preparation");
    await tv.page.evaluate(() => window.appHarness.avplay.finishPrepare("InvalidAccessError"));
    await tv.page.locator(".player-error").waitFor();
    await tv.remote(10009);
    await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
    assert.equal(await tv.page.getByRole("dialog").count(), 0);
});

appTest("natural completion refreshes Details after a delayed Stop", async (tv, playback, catalog) => {
    await signIn(tv);
    await startMovie(tv);
    const [id] = playback.sessions.keys();
    assert.ok(id);
    const path = `/playback/${id}`;
    const stop = tv.fake.hold(path, true);
    const saved = await trackReplyBodies(tv, path, 200);
    try {
        await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
        await tv.eventually(async () => tv.fake.heldReplies === 1, "natural Stop is pending");
        assert.equal(await saved(), 0);
        catalog.progress.delete("movie:m0001");
    } finally { stop.release(); }
    await tv.eventually(async () => await saved() === 1, "delayed natural Stop receipt consumed");
    assert.ok(playback.session(id).receipt);
    await tv.page.locator(".player-next-up .player-title", { hasText: "You've finished" }).waitFor();
    const before = movieReads(tv).length;
    await tv.remote(413);
    await tv.page.locator('[data-view="item:movie:m0001"] [data-focus="play"]').waitFor();
    await tv.eventually(async () => tv.pendingReplies === 0, "natural return settled");
    assert.equal(await tv.page.locator('[data-focus="resume"], [data-focus="start-over"]').count(), 0);
    assert.equal(movieReads(tv).length, before + 1, "a save before exit needs only the return read");
});

appTest("reopening a committed scrub holds its pending resume until Select", async tv => {
    await signIn(tv);
    await startMovie(tv);
    await pauseTvClock(tv);
    await tv.remote(38);
    await tv.remote(13);
    await tv.remote(39);
    await tv.remote(13);
    const seeks = await tv.page.evaluate(() => window.appHarness.avplay.calls.filter(call => call.startsWith("seekTo ")).length);
    await tv.remote(13);
    await tv.page.evaluate(() => window.appHarness.avplay.finishSeek());
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PAUSED");
    assert.equal(await tv.page.locator(".player-bar-preview").count(), 1);
    await tv.remote(13);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PLAYING");
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.calls.filter(call => call.startsWith("seekTo ")).length), seeks);
});

for (const [command, state] of [[415, "PLAYING"], [19, "PAUSED"], [10252, "PAUSED"]] as const) appTest(`a moved reopened scrub keeps its target and latest transport command (${command})`, async tv => {
    await signIn(tv);
    await startMovie(tv);
    await pauseTvClock(tv);
    await tv.remote(38);
    await tv.remote(13);
    await tv.remote(39);
    await tv.remote(13);
    const seeks = await tv.page.evaluate(() => window.appHarness.avplay.calls.filter(call => call.startsWith("seekTo ")).length);
    await tv.remote(13);
    await tv.remote(39);
    const target = Number(await tv.page.getByRole("slider").getAttribute("aria-valuenow"));
    await tv.remote(13);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.calls.filter(call => call.startsWith("seekTo ")).length), seeks);
    await tv.remote(command);
    await tv.page.evaluate(() => window.appHarness.avplay.finishSeek());
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.calls.filter(call => call.startsWith("seekTo ")).at(-1)), `seekTo ${target * 1000}`);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PAUSED");
    await tv.page.evaluate(() => window.appHarness.avplay.finishSeek());
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.positionMs), target * 1000);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), state);
});

appTest("the composed remote seeks and changes audio through the real playback owner", async (tv, playback) => {
    await signIn(tv);
    await startMovie(tv);
    await settleUpNextLookup(tv);
    await pauseTvClock(tv);
    await tv.page.evaluate(() => window.appHarness.avplay.tick(90000));
    await tv.remote(38);
    await tv.remote(13);
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.positionMs), 90000, "preview leaves playback untouched");
    await tv.page.keyboard.press("Enter");
    await tv.page.evaluate(() => window.appHarness.avplay.finishSeek());
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.positionMs), 80000);
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowRight");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "audio");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "file:42:audio:0");
    const id = [...playback.sessions.keys()][0];
    assert.ok(id !== undefined);
    const hold = tv.fake.hold(`/playback/${id}/replan`);
    assert.equal(await tv.page.locator('.player-transport [data-focus="audio"]').getAttribute("aria-expanded"), "true");
    await tv.page.locator('.player-menu [data-focus="file:42:audio:1"]').click();
    assert.equal(await tv.focused(), "audio");
    assert.equal(await tv.page.locator(".player-menu").isVisible(), false);
    assert.equal(await tv.page.locator(".player-status").innerText(), "Changing track", "a track button click must activate the same change as remote Enter");
    hold.release();
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.pendingPrepares > 0), "the new audio plan starts loading");
    assert.equal(await tv.focused(), "player");
    await prepare(tv);
    const session = [...playback.sessions.values()][0];
    assert.equal(session?.audioIndex, 1);
    const change = tv.fake.requests.filter((request) => request.path.endsWith("/replan")).pop();
    assert.equal(change?.body?.operation, "track_change");
    assert.equal(change?.body?.position_seconds, 80);
    assert.equal(await tv.focused(), "audio", "the replanned stream returns focus to the Audio button");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "file:42:audio:1");
    assert.equal(await tv.page.locator('.player-menu [data-focus="file:42:audio:1"]').getAttribute("aria-pressed"), "true");
    await tv.remote(10009);
    assert.equal(await tv.page.locator(".player-menu").isVisible(), false);
    assert.equal(await tv.focused(), "audio");
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PLAYING", "menu Back does not exit playback");
});

appTest("destroy during preparation is idempotent and late callbacks cannot replace a restored picker", async (tv) => {
    await signIn(tv);
    await tv.page.locator('.browse-card:not(.skyline-continue)[data-focus="movie:m0001"]').first().click();
    await tv.page.locator('[data-focus="start-over"]').click();
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.pendingPrepares > 0), "held preparation");
    await tv.page.evaluate(() => { window.appHarness.destroy(); window.appHarness.destroy(); window.appHarness.mount(); });
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    await tv.page.evaluate(() => { window.appHarness.avplay.finishPrepare(); window.appHarness.avplay.listener?.onstreamcompleted(); });
    assert.equal(await tv.screen(), "profiles");
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "NONE");
    assert.equal(await tv.focused(), "profile:p-owner");
});

appTest("native posters keep their shape and the exit modal covers the viewport", async (tv) => {
    await signIn(tv);
    // A late Home answer repaints the cards and detaches the poster a bounding box was just asked for; read it live once the answers have painted.
    await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "Home answers delivered");
    await afterPaint(tv);
    const poster = await readLive(tv, () => {
        const art = document.querySelector('.browse-card:not(.skyline-continue) .browse-art');
        if (art === null || !art.isConnected) return null;
        const box = art.getBoundingClientRect();
        return box.width > 0 ? { width: box.width, height: box.height } : null;
    }, null, () => true, "a laid-out poster");
    assert.ok(Math.abs(poster.height / poster.width - 1.5) < 0.001);
    await tv.remote(10009);
    assert.equal(await tv.focused(), "home");
    assert.equal(await tv.page.getByRole("dialog").count(), 0);
    await tv.remote(10009);
    const dialog = await tv.page.getByRole("dialog").boundingBox();
    assert.deepEqual(dialog, { x: 0, y: 0, width: 1920, height: 1080 });
    const exit = await tv.page.getByRole("button", { name: "Exit", exact: true }).boundingBox();
    const cancel = await tv.page.getByRole("button", { name: "Cancel", exact: true }).boundingBox();
    assert.ok(exit !== null && cancel !== null);
    // The shared card's two 260px buttons, 16px apart in the middle of the screen; the focused one is slightly larger around its own middle.
    assert.deepEqual([exit, cancel].map(box => Math.round(box.x + box.width / 2)), [822, 1098]);
    assert.ok(cancel.y + cancel.height <= 1080);
});

appTest("committing Change Account clears PIN authority while cancelling preserves it", async tv => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await pressPin(tv.page, "2468");
    await tv.page.locator('[data-view="home"] [data-focus="movie:k1"]').waitFor();
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.remote(10009); await tv.remote(10009);
    await tv.page.locator('[data-view="home"] [data-focus="movie:k1"]').waitFor();
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
    await tv.page.locator('.account-card').first().click();
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await tv.page.locator('[data-screen="pin"]').waitFor();
    await pressPin(tv.page, "2468");
    await tv.page.locator('[data-view="home"] [data-focus="movie:k1"]').waitFor();
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles/p-kid/verify-pin").length, 2, "choosing the account again requires fresh PIN proof");
});

appTest("a profile-proof refusal stops playback and leaves the PIN successor intact", async (tv) => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.getByRole("button", { name: "Kid, PIN protected, Kids profile", exact: true }).waitFor();
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await pressPin(tv.page, "2468");
    await tv.page.locator('[data-view="home"] [data-focus="movie:k1"]').waitFor();
    await startMovie(tv, "movie:k1");
    tv.fake.changePin("p-kid", "1357");
    await tv.jump(10000);
    await tv.page.locator('[data-screen="pin"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
    assert.equal(await tv.page.locator(".browse").count(), 0);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "NONE");
    await tv.page.evaluate(() => window.appHarness.avplay.listener?.onstreamcompleted());
    assert.equal(await tv.screen(), "pin", "stale completion cannot repaint over the PIN screen");
});

appTest("sign-out returns its notice to entry and relaunch cannot restore the removed account", async (tv) => {
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.getByRole("button", { name: "Sign out", exact: true }).click();
    await tv.page.getByRole("button", { name: "Sign Out", exact: true }).click();
    await tv.page.locator('[data-screen="entry"]').waitFor();
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-screen="entry"]').waitFor();
    assert.equal(await tv.page.locator("#signin-address").inputValue(), "", "signing out of the last account removes its server");
    assert.equal(await tv.page.locator('[data-screen="profiles"]').count(), 0);
    assert.equal(await tv.page.locator(".browse").count(), 0);
});

appTest("relaunch restores the protected account but still asks who is watching", async (tv) => {
    await signIn(tv);
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.locator('[data-screen="code"]').count(), 0);
    assert.equal(await tv.focused(), "profile:p-owner");
    assert.equal(await tv.page.locator(".browse").count(), 0);
});

appTest("root Back opens an isolated exit dialog; Cancel restores focus and Exit tears down", async (tv) => {
    await tv.remote(10009);
    await tv.page.getByRole("dialog").waitFor();
    assert.equal(await tv.focused(), "cancel-exit");
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.focused(), "exit");
    await tv.remote(10009);
    assert.equal(await tv.page.getByRole("dialog").count(), 0);
    assert.equal(await tv.focused(), "address");
    await signIn(tv);
    // Late Home answers repaint the page and add reads; start once they have landed.
    await tv.eventually(async () => tv.pendingReplies === 0, "Home answers delivered");
    await afterPaint(tv);
    const focused = await tv.focused();
    const requests = tv.fake.requests.length;
    await tv.remote(10009);
    assert.equal(await tv.focused(), "home");
    assert.equal(await tv.page.getByRole("dialog").count(), 0);
    await tv.remote(10009);
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(tv.fake.requests.length, requests, "modal keys never reach browse");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "home");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), focused);
    await tv.remote(10009);
    await tv.remote(10009);
    await tv.page.keyboard.down("Enter");
    await tv.page.locator('[data-focus="exit"]').focus();
    await tv.page.keyboard.up("Enter");
    assert.equal(await tv.page.evaluate(() => window.appHarness.exits), 0, "a press made on Cancel never runs Exit");
    assert.equal(await tv.page.getByRole("dialog").count(), 1, "nor Cancel, once focus left it");
    await tv.page.keyboard.down("Enter");
    await tv.page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await tv.page.keyboard.up("Enter");
    assert.equal(await tv.page.evaluate(() => window.appHarness.exits), 0, "a press that lost the window runs nothing");
    await tv.page.keyboard.down("Enter");
    assert.equal(await tv.page.evaluate(() => window.appHarness.exits), 0, "Exit waits for Select's release");
    await tv.page.keyboard.up("Enter");
    assert.equal(await tv.page.evaluate(() => window.appHarness.exits), 1);
    assert.equal(await tv.page.locator("#root").evaluate((root) => root.childElementCount), 0);
    await tv.remote(10009);
    assert.equal(await tv.page.getByRole("dialog").count(), 0, "teardown removed the app key listener");
});

appTest("library scope survives a full app remount for the same server and profile", async (tv, _playback, catalog) => {
    const owner = catalog.households.get("p-owner");
    assert.ok(owner !== undefined);
    owner.hidden = null;
    await signIn(tv);
    await tv.page.locator('[data-focus="movies"]').focus();
    await tv.jump(250);
    await tv.page.locator('[data-focus="library:15"]').click();
    await tv.page.locator('[data-view="library:15"]').waitFor();
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator('[data-view="home"]').waitFor();
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.locator('[data-view="library:15"]').waitFor();
    assert.equal(tv.fake.requests.filter(request => request.path.startsWith("/library/") && request.path.split("?")[0]?.endsWith("/sections")).at(-1)?.path.split("?")[0], "/library/15/sections");
    assert.equal(await tv.page.locator('.skyline-roots [aria-current="page"]').getAttribute("data-focus"), "movies");
});

appTest("the profile menu opens without changing content, stays dismissed after Back and signs out through its owner", async (tv) => {
    await signIn(tv);
    await tv.page.clock.pauseAt(await tv.page.evaluate(() => Date.now() + 1000));
    const requests = tv.fake.requests.length;
    await tv.page.locator('[data-focus="profiles"]').focus();
    await tv.jump(249);
    assert.equal(await tv.page.locator(".skyline-selector").first().isVisible(), false);
    await tv.jump(1);
    assert.equal(await tv.page.locator(".skyline-selector").first().isVisible(), true);
    assert.equal(await tv.focused(), "profiles");
    assert.equal(tv.fake.requests.length, requests);
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "history");
    await tv.remote(10009);
    await tv.jump(500);
    assert.equal(await tv.page.locator(".skyline-selector").first().isVisible(), false);
    assert.equal(await tv.focused(), "profiles");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "history", "Select enters the menu immediately");
    for (const destination of ["settings", "switch-profile", "switch-server"]) {
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), destination);
    }
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "signout");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "cancel-signout");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "confirm-signout");
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-screen="entry"]').waitFor();
    assert.equal(tv.fake.revokedSessions.size, 1);
    assert.equal(await tv.page.locator(".browse").count(), 0);
});

appTest("an exit failure keeps the dialog usable and Cancel restores the app", async (tv) => {
    await tv.page.evaluate(() => window.appHarness.failExit());
    await tv.remote(10009);
    await tv.page.keyboard.press("ArrowLeft");
    await tv.page.keyboard.press("Enter");
    await tv.page.getByRole("alert").waitFor();
    await tv.remote(10009);
    assert.equal(await tv.focused(), "address");
    assert.equal(await tv.page.evaluate(() => window.appHarness.exits), 0);
});

appTest("profile loading cannot remove the exit dialog or steal its focus", async (tv) => {
    const hold = tv.fake.hold("/profiles");
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    tv.fake.approve(code);
    await tv.jump(5000);
    // "Signed in as …" holds for a second before sign-in moves on.
    await tv.jump(1000);
    await tv.page.locator('[data-screen="profiles-loading"]').waitFor();
    await tv.remote(10009);
    await tv.page.getByRole("dialog").waitFor();
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.focused(), "exit");
    hold.release();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await tv.page.getByRole("dialog").isVisible(), true, "screen updates must preserve the modal");
    assert.equal(await tv.focused(), "exit", "screen updates must preserve modal focus");
    await tv.page.keyboard.press("ArrowRight");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.page.getByRole("dialog").count(), 0);
    assert.equal(await tv.focused(), "profile:p-owner");
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"]').waitFor();
    assert.equal(await tv.page.evaluate(() => window.appHarness.exits), 0);
});

appTest("missing AVPlay gives a usable Back state without creating a playback session", async (tv, playback) => {
    await tv.page.evaluate(() => window.appHarness.mount(false));
    await signIn(tv);
    await tv.page.locator('.browse-card:not(.skyline-continue)[data-focus="movie:m0001"]').first().click();
    await tv.page.locator('[data-focus="start-over"]').click();
    await tv.page.getByRole("heading", { name: "Playback unavailable", exact: true }).waitFor();
    assert.equal(playback.sessions.size, 0);
    await tv.remote(10009);
    await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
    assert.equal(await tv.focused(), "start-over");
});

test("the production entry uses platform ports and stops at the native sign-in screen", async () => {
    const tv = await openTv(browser, { app: "application", production: true });
    try {
        await tv.page.locator('[data-screen="entry"]').waitFor();
        assert.equal(await tv.focused(), "address");
        assert.equal(await tv.page.locator("object").count(), 0, "the player, not the package, creates AVPlay objects");
        await tv.remote(10009);
        await tv.page.keyboard.press("ArrowLeft");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.evaluate(() => window.appHarness.exits), 1);
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("the production entry names Auger and the package version on every API request (#1063)", async () => {
    const version = /<widget\b[^>]*\bversion="([^"]+)"/.exec(readFileSync(new URL("../../app/config.xml", import.meta.url), "utf8"))?.[1];
    assert.ok(version !== undefined && version !== "");
    const tv = await openTv(browser, { app: "application", production: true });
    try {
        await tv.page.locator('[data-screen="entry"]').waitFor();
        await tv.page.fill("#signin-address", "silo.example.test");
        await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
        await tv.page.locator('[data-screen="code"]').waitFor();
        assert.ok(tv.fake.requests.length > 0);
        for (const request of tv.fake.requests) {
            assert.equal(request.headers["x-silo-client"], "Auger", `${request.method} ${request.path}`);
            assert.equal(request.headers["x-silo-client-version"], version, `${request.method} ${request.path}`);
        }
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("a secure-platform startup failure has a focused retry and can recover", async () => {
    const tv = await openTv(browser, { app: "application", production: true });
    try {
        await tv.page.addInitScript(() => {
            const real = globalThis.crypto;
            Object.defineProperty(globalThis, "crypto", { configurable: true, get() { throw new Error("platform unavailable"); } });
            Object.defineProperty(globalThis, "restoreCrypto", { value: () => Object.defineProperty(globalThis, "crypto", { value: real }) });
        });
        await tv.page.reload();
        await tv.page.locator('[data-screen="startup-failed"]').waitFor();
        assert.equal(await tv.focused(), "retry");
        await tv.page.evaluate(() => {
            const restore: unknown = Reflect.get(globalThis, "restoreCrypto");
            if (typeof restore === "function") { restore(); }
        });
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-screen="entry"]').waitFor();
        assert.equal(await tv.focused(), "address");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

appTest("a new profile cannot send an incident recorded before the switch", async (tv, playback) => {
    const reports: { inc?: { stage: string }; play?: { e?: string } }[] = [];
    await tv.page.route(DIAGNOSTICS_RELAY_URL, async route => {
        reports.push(route.request().postDataJSON());
        await route.fulfill({ json: { ok: true, status: "created", issueNumber: 902, reportId: "AUG-902" } });
    });
    await signIn(tv);
    playback.next.push({ terminal: "session_expired" });
    await tv.page.locator('.skyline-continue[data-focus="movie:m0001"]').focus();
    await tv.remote(415);
    await tv.page.locator(".player-error").waitFor();
    await tv.remote(10009);

    const sendFromSettings = async (): Promise<void> => {
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="settings"]').click();
        await tv.page.locator('[data-focus="supportAbout"]').click();
        await tv.page.locator('[data-focus="send-diagnostics"]').click();
        await tv.page.locator('[data-focus="send-diagnostics-playback"]').click();
        await tv.page.getByText(/AUG-902/).first().waitFor();
    };
    await sendFromSettings();
    assert.equal(reports[0]?.inc?.stage, "start");
    await tv.remote(10009);
    await tv.remote(10009);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="switch-profile"]').click();
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await pressPin(tv.page, "2468");
    await tv.page.locator('[data-view="home"]').waitFor();
    await sendFromSettings();
    assert.equal(reports.length, 2);
    assert.equal(reports[1]?.inc, undefined);
    assert.equal(reports[1]?.play?.e, undefined);
});

for (const [reason, title, message] of [
    ["admin", "Playback stopped by admin", "An administrator ended this playback session."],
    ["no_progress", "Playback stopped", "Playback stopped because it stalled for too long."],
    [undefined, "Playback stopped", "This playback session ended. Start playing again."],
] as const) appTest(`a server end (${reason ?? "unspecified"}) offers only Go Back and sends no automatic report`, async (tv, playback) => {
    const reports: string[] = [];
    await tv.page.route(DIAGNOSTICS_RELAY_URL, async route => {
        reports.push(route.request().postData() ?? "");
        await route.fulfill({ json: { ok: true, status: "created", issueNumber: 902, reportId: "AUG-902" } });
    });
    await signIn(tv);
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.page.locator('[data-focus="supportAbout"]').click();
    const automatic = tv.page.locator('[data-focus="auto-diagnostics"]');
    await automatic.click();
    assert.equal(await automatic.getAttribute("aria-checked"), "true");
    await tv.remote(10009);
    await tv.remote(10009);
    await startMovie(tv);
    await pauseTvClock(tv);
    const [id] = playback.sessions.keys();
    assert.ok(id);
    const refusal = problem(410, "playback_session_ended", "Private title");
    tv.fake.script(`/playback/${id}/progress`, { ...refusal, body: { ...refusal.body as object, reason, detail: "Private detail" } });
    await tv.jump(10000);
    const card = tv.page.locator(".player-error-wall");
    await card.waitFor();
    assert.equal(await card.locator(".player-title").innerText(), title);
    assert.equal(await card.locator(".player-error-text").innerText(), message);
    assert.doesNotMatch(await tv.page.locator("body").innerText(), /Private/);
    await tv.jump(60000);
    assert.equal(await card.getByRole("button").count(), 1);
    assert.equal(await tv.focused(), "back");
    await tv.remote(13);
    await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
    assert.deepEqual(reports, []);
});

appTest("playback stats and structured playback errors flow into Support & About without leaking server text (#847)", async (tv, playback) => {
    const autoPayloads: string[] = [];
    await tv.page.route(DIAGNOSTICS_RELAY_URL, async route => {
        autoPayloads.push(route.request().postData() ?? "");
        await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ ok: true, status: "created", issueNumber: 902, reportId: "AUG-902" }) });
    });
    await signIn(tv);
    // Start real playback through AVPlay preparation, trigger an AVPlay codec error fallback, and confirm Diagnostics records it.
    await startMovie(tv);
    await tv.page.evaluate(() => {
        window.appHarness.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    });
    await prepare(tv);
    await leavePlayer(tv);
    await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();

    // Open Settings > Support & About and confirm the recorded playback plan, source/stream/subtitle telemetry, AVPlay error, and fallback event appear.
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="supportAbout"]').click();
    await tv.page.getByText("Direct play · MP4", { exact: true }).waitFor();
    await tv.page.getByText("Original HTTP", { exact: true }).waitFor();
    await tv.page.getByText("HTTP · MP4", { exact: true }).waitFor();
    await tv.page.getByText("Source file", { exact: true }).waitFor();
    await tv.page.getByText("Subtitle mode", { exact: true }).waitFor();
    await tv.page.getByText("HDR setting", { exact: true }).waitFor();
    await tv.page.getByText("Route fallbacks", { exact: true }).waitFor();
    await tv.page.getByText("PLAYER_ERROR_NOT_SUPPORTED_FORMAT", { exact: true }).waitFor();
    await tv.page.getByText("Recorded events", { exact: true }).waitFor();
    const initialPaneText = await tv.page.locator(".settings-pane").innerText();
    assert.ok(initialPaneText.includes("avplay PLAYER_ERROR_NOT_SUPPORTED_FORMAT (fallback #1)"), initialPaneText);

    // Opt in to Automatic Error Reports so the upcoming terminal failure fires one redacted auto-report silently.
    await tv.page.locator('[data-focus="auto-diagnostics"]').click();
    assert.equal(await tv.page.locator('[data-focus="auto-diagnostics"]').getAttribute("aria-checked"), "true");
    await tv.remote(10009);
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();

    // Trigger a structured terminal failure; Diagnostics records the structured code and fires one opt-in auto-report.
    playback.next.push({ terminal: "source_unreadable" });
    await tv.page.locator('.skyline-continue[data-focus="movie:m0001"]').focus();
    await tv.remote(415);
    await tv.page.locator(".player-error").waitFor();
    await tv.eventually(async () => autoPayloads.length === 1, "opt-in automatic error report posted");
    const autoJson = JSON.parse(autoPayloads[0]!) as { auto?: boolean; play?: { e?: string }; inc?: { stage: string; pl: unknown; open: boolean } };
    assert.equal(autoJson.auto, true);
    assert.equal(autoJson.inc?.stage, "start");
    assert.equal(autoJson.inc.pl, "not_reached");
    assert.equal(autoJson.inc.open, false);
    assert.equal(autoJson.play?.e, "terminal: source_unreadable");
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();

    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="supportAbout"]').click();
    await tv.page.getByText("terminal: source_unreadable", { exact: true }).waitFor();
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();

    // Trigger a server error whose free-form title and detail carry a private title, an account name, a URL, an email address and
    // credential-shaped values; neither the error wall nor Diagnostics may show the free-form text, and Diagnostics keeps the status.
    const leaked = problem(422, "validation_failed", "Private Movie Title for alice cannot play");
    const privateDetail = "See https://private.example.test/media/SYNTH-URL-7f3a?token=SYNTH-TOKEN-3b9c for synthetic.viewer@example.test, password SYNTH-PASSWORD-51d2";
    tv.fake.script("/playback/start", { ...leaked, body: { ...(leaked.body as Record<string, unknown>), detail: privateDetail } });
    await tv.page.locator('.skyline-continue[data-focus="movie:m0001"]').focus();
    await tv.remote(415);
    await tv.page.locator(".player-error").waitFor();
    assert.equal(await tv.page.locator(".player-error-text").textContent(), "Some values aren’t valid. Check them and try again.");
    const wallText = await tv.page.locator(".player-error").innerText();
    for (const marker of ["Private Movie Title", "alice", "private.example.test", "SYNTH-URL-7f3a", "synthetic.viewer@example.test", "SYNTH-TOKEN-3b9c", "SYNTH-PASSWORD-51d2"]) {
        assert.ok(!wallText.includes(marker), `${marker} must never show on the error wall`);
    }
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();

    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="supportAbout"]').click();
    await tv.page.getByText("server: HTTP 422", { exact: true }).waitFor();
    assert.equal(autoPayloads.length, 1, "non-fatal server errors and cooldown must not send duplicate automatic reports");
    const paneText = await tv.page.locator(".settings-pane").innerText();
    assert.ok(!paneText.includes("Private Movie Title"), "free-form server movie title must never enter diagnostics");
    assert.ok(!paneText.includes("alice"), "free-form server account name must never enter diagnostics");

    // Clear Session Log removes both playback and event history.
    await tv.page.locator('[data-focus="clear-diagnostics"]').click();
    await tv.page.getByText("No playback recorded yet in this session.", { exact: true }).waitFor();
    await tv.page.getByText("No events recorded yet.", { exact: true }).waitFor();

    // Uncaught window error and unhandled rejection stay silent when auto-report is Off, and send safe error class names (never free-form messages) when On.
    await tv.page.locator('[data-focus="auto-diagnostics"]').click();
    assert.equal(await tv.page.locator('[data-focus="auto-diagnostics"]').getAttribute("aria-checked"), "false");
    await tv.page.evaluate(() => {
        window.dispatchEvent(new ErrorEvent("error", { error: new TypeError("Secret Movie for alice"), message: "Secret Movie for alice" }));
    });
    assert.equal(autoPayloads.length, 1, "disabled auto-report must not post on uncaught window errors");

    await tv.page.locator('[data-focus="auto-diagnostics"]').click();
    assert.equal(await tv.page.locator('[data-focus="auto-diagnostics"]').getAttribute("aria-checked"), "true");
    await tv.jump(16 * 60 * 1000);
    await tv.page.evaluate(() => {
        const rejection = new Event("unhandledrejection") as Event & { reason?: unknown };
        rejection.reason = new RangeError("Private Title for bob");
        window.dispatchEvent(rejection);
    });
    await tv.eventually(async () => autoPayloads.length === 2, "enabled auto-report posts safe error class on unhandled rejection");
    const crashJson = JSON.parse(autoPayloads[1]!) as { auto?: boolean; err?: string };
    assert.equal(crashJson.auto, true);
    assert.equal(crashJson.err, "RangeError");
    assert.ok(!autoPayloads[1]!.includes("Private Title") && !autoPayloads[1]!.includes("bob"), "uncaught error messages must never leave the TV");
});

appTest("cold startup shows the Auger startup splash while migrating saved accounts and clears it on load (#992)", async tv => {
    await signIn(tv, false);
    const mountHeldMigration = async (): Promise<void> => {
        await tv.page.evaluate(() => {
            const text = "https://silo.example.test";
            let hash = 0x811c9dc5;
            for (let i = 0; i < text.length; i++) {
                hash ^= text.charCodeAt(i);
                hash = Math.imul(hash, 0x01000193) >>> 0;
            }
            const legacyKey = `silo.native.v1.${(hash + 0x100000000).toString(16).slice(1)}.a`;
            const items = window.appHarness.keyManager.items;
            const legacyEntry = [...items.entries()].find(([key]) => key.startsWith("silo.native.v1."));
            if (legacyEntry === undefined) throw new Error("missing saved credential");
            for (const key of [...items.keys()]) {
                if (key.startsWith("silo.native.v1.")) items.delete(key);
            }
            items.set(legacyKey, legacyEntry[1]);
            window.appHarness.storage.removeItem("silo.native.accounts.v1");
            window.appHarness.storage.setItem("silo.native.server", text);
            Reflect.set(globalThis, "__heldMigrationSaves", window.appHarness.keyManager.holdSaves());
            window.appHarness.mount();
        });
    };
    await mountHeldMigration();
    const splash = tv.page.locator(".auger-startup-splash");
    await splash.waitFor({ state: "visible" });
    const wordmark = splash.locator("img.auger-loading-wordmark");
    await wordmark.waitFor({ state: "visible" });
    assert.equal(await wordmark.getAttribute("src"), "img/auger-wordmark.png");
    await tv.eventually(async () => await wordmark.evaluate(node => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0), "startup splash wordmark decoded");
    const spinner = splash.locator(".marquee-spinner");
    assert.equal(await spinner.isVisible(), true);
    const splashState = await splash.evaluate(node => ({
        color: getComputedStyle(node).color,
        focused: document.activeElement === node,
        spinnerBorderColor: getComputedStyle(node.querySelector(".marquee-spinner")!).borderTopColor,
        lang: node.getAttribute("lang"),
        dir: node.getAttribute("dir"),
        listeners: window.appHarness.catalogListeners(),
    }));
    assert.equal(splashState.color, "rgb(237, 237, 237)");
    assert.equal(splashState.spinnerBorderColor, "rgb(237, 237, 237)");
    assert.equal(splashState.focused, true);
    assert.equal(splashState.lang, "en");
    assert.equal(splashState.dir, "ltr");
    assert.equal(splashState.listeners, 1);

    await tv.page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await spinner.evaluate(node => getComputedStyle(node).animationName), "none");
    await tv.page.emulateMedia({ reducedMotion: "no-preference" });

    // Back during the startup splash opens the Exit dialog above the splash and returns focus on Cancel.
    await tv.remote(10009);
    const exitDialog = tv.page.getByRole("dialog", { name: "Exit Auger?" });
    await exitDialog.waitFor({ state: "visible" });
    await tv.page.evaluate(() => document.addEventListener("keydown", () => { document.body.dataset.leaked = ""; }, { once: true }));
    await tv.down(49);
    assert.equal(await tv.page.locator("body[data-leaked]").count(), 0, "a number button never reaches the screen behind the dialog");
    const stacking = await tv.page.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>(".app-exit")!;
        const panel = document.querySelector<HTMLElement>(".app-exit-panel")!;
        const splashEl = document.querySelector<HTMLElement>(".auger-startup-splash")!;
        const rect = panel.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return {
            exitZ: Number(getComputedStyle(dialog).zIndex),
            splashZ: Number(getComputedStyle(splashEl).zIndex),
            hitInDialog: hit !== null && dialog.contains(hit),
        };
    });
    assert.ok(stacking.exitZ > stacking.splashZ && stacking.hitInDialog, JSON.stringify(stacking));
    await tv.page.keyboard.press("Enter");
    await exitDialog.waitFor({ state: "detached" });
    assert.equal(await splash.evaluate(node => document.activeElement === node), true);

    await tv.page.evaluate(() => {
        window.appHarness.showLanguage("de");
        window.appHarness.landLanguage("de", { "common.loading": "Wird geladen" });
    });
    assert.equal(await splash.getAttribute("aria-label"), "Wird geladen");
    assert.equal(await splash.getAttribute("lang"), "de");
    assert.equal(await splash.getAttribute("dir"), "ltr");
    await tv.page.evaluate(() => { window.appHarness.showLanguage(null); });

    await tv.page.evaluate(() => {
        (Reflect.get(globalThis, "__heldMigrationSaves") as { release(): void }).release();
        Reflect.deleteProperty(globalThis, "__heldMigrationSaves");
    });
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    assert.equal(await splash.count(), 0);
    assert.equal(await tv.page.evaluate(() => window.appHarness.catalogListeners()), 1, "clearStartupSplash releases the splash catalog listener once profiles mount");

    await tv.page.evaluate(() => { window.appHarness.destroy(); });
    assert.equal(await tv.page.evaluate(() => window.appHarness.catalogListeners()), 0);

    await mountHeldMigration();
    await splash.waitFor({ state: "visible" });
    assert.equal(await tv.page.evaluate(() => window.appHarness.catalogListeners()), 1);
    await tv.page.evaluate(() => {
        window.appHarness.destroy();
        (Reflect.get(globalThis, "__heldMigrationSaves") as { release(): void }).release();
        Reflect.deleteProperty(globalThis, "__heldMigrationSaves");
    });
    assert.equal(await splash.count(), 0);
    assert.equal(await tv.page.evaluate(() => window.appHarness.catalogListeners()), 0, "app.destroy releases the startup splash catalog listener while migration is pending");
});

appTest("remembered-profile cold launch shows the Auger startup splash during offline restore and removes it before Home (#992)", async tv => {
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    await approveSignIn(tv, code);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await pressPin(tv.page, "2468");
    await tv.page.locator('[data-focus="remember"]').click();
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
    await tv.page.evaluate(() => {
        const root = document.getElementById("root")!;
        const seen: { wordmarkSrc: string | null; hasSpinner: boolean }[] = [];
        const observer = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (node instanceof HTMLElement && node.classList.contains("auger-startup-splash")) {
                        seen.push({
                            wordmarkSrc: node.querySelector("img.auger-loading-wordmark")?.getAttribute("src") ?? null,
                            hasSpinner: node.querySelector(".marquee-spinner") !== null,
                        });
                    }
                }
            }
        });
        observer.observe(root, { childList: true });
        Reflect.set(globalThis, "__splashObserver", observer);
        Reflect.set(globalThis, "__splashSeen", seen);
        window.appHarness.mount();
    });
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor({ timeout: 5000 });
    const seen = await tv.page.evaluate(() => {
        (Reflect.get(globalThis, "__splashObserver") as MutationObserver).disconnect();
        const records = Reflect.get(globalThis, "__splashSeen") as { wordmarkSrc: string | null; hasSpinner: boolean }[];
        Reflect.deleteProperty(globalThis, "__splashObserver");
        Reflect.deleteProperty(globalThis, "__splashSeen");
        return records;
    });
    assert.ok(seen.length >= 2, `expected startup and remembered-launch splashes, saw ${seen.length}`);
    for (const entry of seen) {
        assert.deepEqual(entry, { wordmarkSrc: "img/auger-wordmark.png", hasSpinner: true });
    }
    assert.equal(await tv.page.locator(".auger-startup-splash").count(), 0);
});

appTest("a TV joining a group closes the open speed picker and shares its remote presses (#1407)", async (tv, playback) => {
    tv.fake.remoteDevicesEnabled = true;
    let grouped = false;
    let revision = 1;
    const operations: Record<string, unknown>[] = [];
    tv.fake.extraRoutes.unshift((method, path, _headers, body) => {
        if (method !== "POST" || !path.startsWith("/playback/remote/")) return undefined;
        if (path === "/playback/remote/operations" && body) operations.push(body);
        const session = [...playback.sessions.keys()][0];
        const devices = grouped ? [
            { id: "tv", group_id: "group", session_id: session, position: 100, leader: true },
            { id: "phone", group_id: "group", session_id: "phone-session", position: 100 },
        ] : [];
        return { status: 200, body: { self_id: "tv", revision, server_ms: 10_000 + revision, devices, commands: [],
            operations: operations.map(op => ({ id: op.id, action: op.action, status: "failed" })) } };
    });
    await signIn(tv);
    await tv.page.evaluate(() => {
        const avplay = window.appHarness.avplay;
        Object.assign(avplay, { setSpeed: (speed: number) => (avplay.calls as string[]).push("setSpeed " + speed) });
    });
    await startMovie(tv);
    await tv.page.evaluate(() => window.appHarness.avplay.tick(100_000));
    await tv.remote(40);
    await tv.page.locator('[data-screen="player"] [data-focus="playback"]').click();
    const speed = tv.page.locator('[data-focus="video-speed"]');
    await speed.click();
    await tv.remote(40);
    assert.equal(await tv.focused(), "subtitle-picker:2");
    grouped = true;
    revision++;
    await tv.eventually(async () => await tv.page.locator(".player-menu-picker").count() === 0, "the group closed the picker");
    assert.equal(await tv.focused(), "video-speed");
    assert.equal(await speed.getAttribute("aria-disabled"), "true");
    await tv.remote(10009);
    await tv.remote(19);
    await tv.eventually(async () => operations.length === 1, "the group received Pause");
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.state), "PLAYING");
    await tv.remote(417);
    await tv.eventually(async () => operations.length === 2, "the group received the timed skip");
    assert.deepEqual(operations.map(op => [op.action, op.position]), [["pause", undefined], ["seek", 110]]);
    await tv.eventually(async () => await tv.page.locator(".player-bar").getAttribute("aria-valuenow") === "100", "the refused skip cleared");
    await pauseTvClock(tv);
    await tv.remote(10009);
    assert.equal(await tv.focused(), "player");
    await tv.remote(39);
    await tv.jump(100);
    await tv.remote(39);
    await tv.jump(349);
    assert.equal(operations.length, 2, "a group waits for the whole burst");
    await tv.jump(1);
    await tv.eventually(async () => operations.length === 3, "the group received one seek");
    assert.deepEqual(operations.slice(2).map(op => [op.action, op.position]), [["seek", 120]]);
    grouped = false;
    revision++;
    await tv.jump(250);
    await tv.remote(40);
    await tv.page.locator('[data-screen="player"] [data-focus="playback"]').click();
    await tv.eventually(async () => await speed.getAttribute("aria-disabled") === "false", "the speed choices came back");
    await speed.click();
    assert.deepEqual(await tv.page.locator(".player-menu-picker-options [data-focus]").allInnerTexts(), ["1×", "2×"]);
});
