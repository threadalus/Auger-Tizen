// Shared setup for the Change Account and Settings › Accounts UI tests: a signed-in TV with extra saved accounts.

import assert from "node:assert/strict";
import type { Browser } from "playwright";
import { APP_LANGUAGE_KEY } from "../../../src/contracts/v2/settings.ts";
import { FakeCatalog } from "../../native/support/fakeCatalog.ts";
import { FakeSettings } from "../../native/support/fakeSettings.ts";
import { homeDetailsRead, openTv, type Tv } from "./tv.ts";

export interface SeedRow { id: string; baseUrl: string; username: string; profileCount: number; needsSignIn: boolean; lastUsedAt?: number }

/** Stands for the signed-in account's server, which is only known once the app has signed in. */
export const ACTIVE = "@active";

/** `language` is the App Language the signed-in profile has stored, so the screens read in it from the first read. */
export async function withSignedInTv(browser: Browser, body: (tv: Tv) => Promise<void>, language?: string): Promise<void> {
    const tv = await openTv(browser, { app: "application" });
    const catalog = new FakeCatalog();
    catalog.fileIds.set("movie:m0001", "42");
    tv.fake.catalog = catalog;
    if (language !== undefined) {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 28;
        settings.profile().set(APP_LANGUAGE_KEY, language);
    }
    try {
        await signIn(tv);
        await body(tv);
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
}

/** Rewrites the saved list: the signed-in account keeps its identity but gets `ownerLastUsedAt`; `extra` rows follow. */
export async function seedAccounts(tv: Tv, ownerLastUsedAt: number, extra: readonly SeedRow[]): Promise<{ owner: string; baseUrl: string }> {
    return tv.page.evaluate(([stamp, rows]) => {
        const storage = window.appHarness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!) as { accounts: Record<string, unknown>[] };
        const owner = saved.accounts[0]!;
        owner.lastUsedAt = stamp;
        for (const row of rows) saved.accounts.push({ ...owner, ...row, baseUrl: row.baseUrl === "@active" ? owner.baseUrl : row.baseUrl, accountId: row.id, serverId: row.id.startsWith("x") ? "other-server" : owner.serverId });
        storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
        return { owner: owner.id as string, baseUrl: owner.baseUrl as string };
    }, [ownerLastUsedAt, extra] as const);
}

export async function openChangeAccount(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('.skyline-selector [data-focus="switch-server"]').click();
    await tv.page.locator('[data-view="change-account"]').waitFor();
}

export async function openSettingsAccounts(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('.skyline-selector [data-focus="settings"]').click();
    await tv.page.locator('[data-focus="accountServer"]').click();
    await tv.page.locator('[data-focus="accounts"]').click();
    await tv.page.locator('[data-view="accounts-settings"]').waitFor();
}

export const keys = (tv: Tv, selector: string): Promise<string[]> =>
    tv.page.locator(selector).evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus") ?? ""));

export async function signIn(tv: Tv, remember = false): Promise<void> {
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    tv.fake.approve(code);
    await tv.jump(5000);
    await tv.page.locator('[data-screen="approved"], [data-screen="notice"], [data-screen="profiles"]').waitFor();
    if (await tv.screen() === "approved") await tv.jump(1000);
    await tv.page.locator('[data-screen="notice"], [data-screen="profiles"]').waitFor();
    if (await tv.screen() === "notice") await tv.page.getByRole("button", { name: "Continue", exact: true }).click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator(remember ? '[data-focus="remember"]' : '[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    await homeDetailsRead(tv);
}

/** Approves the code on screen, as a phone does, and leaves the sign-in screens. */
export async function approveCode(tv: Tv): Promise<void> {
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    tv.fake.approve(code);
    await tv.jump(5000);
    const signedIn = tv.page.locator('[data-screen="notice"], [data-screen="profiles"], [data-screen="remember-profile"], [data-view="home"]').first();
    await tv.page.locator('[data-screen="approved"]').or(signedIn).first().waitFor();
    if (await tv.screen() === "approved") await tv.jump(1000);
    await signedIn.waitFor();
    if (await tv.screen() === "notice") await tv.page.getByRole("button", { name: "Continue", exact: true }).click();
}

/** Signs in to a real second account (alex) from Home, beside laura, and opens its owner profile. */
export async function addAlex(tv: Tv, remember = false): Promise<void> {
    tv.fake.nextUser = { id: "2", username: "alex" };
    await openChangeAccount(tv);
    await tv.page.locator('[data-focus="add-account"]').click();
    await approveCode(tv);
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator(remember ? '[data-focus="remember"]' : '[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
}
