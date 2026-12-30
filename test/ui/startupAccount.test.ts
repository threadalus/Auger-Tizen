// The startup account question: with two or more saved accounts, Change Account opens wherever Profile Selection needs a choice.
// Apple TV source: silo-apple 8d9b2395
// ProfileLaunchState.swift promptAtLaunch / promptAfterBackground; AppRouter+Accounts.swift commitLaunchRoute,
// showProfileSelectionAfterReturn, showCurrentAccountPicker; TVChangeAccountView.swift returnToRail.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { LaunchBehavior } from "../../src/session/profileLaunch.ts";
import { addAlex, approveCode, openChangeAccount, withSignedInTv } from "./support/accounts.ts";
import { pauseTvClock, suiteBrowser, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const BACK = 10009;
const PROMPT = '[data-view="change-account"]';
const PICKER = '[data-screen="profiles"]';
const HOME = '[data-view="home"]';
const card = (tv: Tv, name: string) => tv.page.locator(".account-card").filter({ hasText: name });

function household(tv: Tv, ids: readonly string[]): void {
    tv.fake.profiles = { ...tv.fake.profiles, items: (tv.fake.profiles.items as { id: string }[]).filter(item => ids.includes(item.id)) };
}

async function restart(tv: Tv): Promise<void> {
    await tv.page.evaluate(() => { window.appHarness.destroy(); window.appHarness.mount(); });
}

async function visibility(tv: Tv, hidden: boolean): Promise<void> {
    await tv.page.evaluate(value => {
        Object.defineProperty(document, "hidden", { configurable: true, value });
        document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
}

/** Waits for whichever screen startup ends on, and checks it is the expected one. */
async function landsOn(tv: Tv, expected: string, what: string): Promise<void> {
    await tv.page.locator([PROMPT, PICKER, HOME].join(", ")).first().waitFor();
    for (const screen of [PROMPT, PICKER, HOME]) assert.equal(await tv.page.locator(screen).count(), screen === expected ? 1 : 0, `${what}: ${screen}`);
}

/** Forgets that the app was ever away, as after a crash or a power cut. */
async function forgetAway(tv: Tv): Promise<void> {
    await tv.page.evaluate(() => {
        const items = window.appHarness.storage.items;
        for (const key of [...items.keys()]) if (key.endsWith(":away")) items.delete(key);
    });
}

/** Rewrites every remembered account's saved startup setting. */
async function setBehavior(tv: Tv, behavior: LaunchBehavior): Promise<void> {
    await tv.page.evaluate(value => {
        const items = window.appHarness.storage.items;
        for (const [key, raw] of items) {
            if (!key.startsWith("silo.native.profileLaunch:") || key.endsWith(":away")) continue;
            const choice = JSON.parse(raw) as { remember: boolean };
            if (choice.remember) items.set(key, JSON.stringify({ ...choice, behavior: value }));
        }
    }, behavior);
}

test("Every Time asks which account at launch before the only profile opens, and asks again after a restart", async () => {
    await withSignedInTv(browser, async tv => {
        await addAlex(tv);
        household(tv, ["p-owner"]);
        for (const launch of ["first launch", "restart while the question shows"]) {
            const before = tv.fake.requests.length;
            await tv.page.evaluate(() => window.appHarness.destroy());
            await forgetAway(tv);
            await tv.page.evaluate(() => window.appHarness.mount());
            await landsOn(tv, PROMPT, launch);
            assert.equal(await tv.page.locator(`${PROMPT} .account-card:focus`).innerText().then(text => /alex/.test(text) && /CURRENT/.test(text)), true, "the current account has focus");
            assert.deepEqual(tv.fake.requests.slice(before).filter(request => request.path.startsWith("/profiles") || request.path.startsWith("/home")), [], "no profile is read or opened");
        }
        await card(tv, "alex").click();
        await tv.page.locator(HOME).waitFor();
        assert.equal(await tv.page.locator(PROMPT).count(), 0);
    });
});

for (const [ids, expected] of [[["p-owner"], HOME], [["p-kid"], PICKER], [["p-owner", "p-kid"], PICKER]] as const) {
    test(`from the startup question ${ids.join(" and ")} opens ${expected === HOME ? "directly" : "its picker"} for the current and another account`, async () => {
        await withSignedInTv(browser, async tv => {
            await addAlex(tv);
            household(tv, ids);
            // alex is current until laura is chosen; then alex is the other account.
            for (const name of ["alex", "laura", "alex"]) {
                await restart(tv);
                await landsOn(tv, PROMPT, `launch before ${name}`);
                await card(tv, name).click();
                await tv.page.locator(PROMPT).waitFor({ state: "detached" });
                await landsOn(tv, expected, name);
            }
        });
    });
}

test("Back from the startup question reaches the servers, then the exit question, and never a profile", async () => {
    await withSignedInTv(browser, async tv => {
        await addAlex(tv);
        household(tv, ["p-owner"]);
        await restart(tv);
        await landsOn(tv, PROMPT, "launch");
        const onRail = (): Promise<boolean> => tv.page.evaluate(() => document.activeElement?.closest(".accounts-rail") !== null);
        await tv.remote(BACK);
        assert.equal(await onRail(), true, "Back moves from the accounts to the servers");
        const server = await tv.focused();
        for (let round = 0; round < 2; round++) {
            await tv.remote(BACK);
            await tv.page.getByRole("dialog", { name: "Exit Auger?" }).waitFor();
            await tv.remote(BACK);
            assert.equal(await tv.page.getByRole("dialog", { name: "Exit Auger?" }).count(), 0);
            await landsOn(tv, PROMPT, "after cancelling exit");
            assert.equal(await tv.focused(), server, "focus returns to the server");
        }
        // Backing out of Add Server returns to the same question, still with nothing behind it.
        await tv.page.locator('[data-focus="add-server"]').click();
        await tv.page.locator('[data-screen="entry"]').waitFor();
        await tv.remote(BACK);
        await tv.page.locator(PROMPT).waitFor();
        await tv.remote(BACK);
        await tv.remote(BACK);
        await tv.page.getByRole("dialog", { name: "Exit Auger?" }).waitFor();
        await landsOn(tv, PROMPT, "behind the exit question");
    });
});

test("an expired account chosen from the startup question signs in and is not asked about again", async () => {
    await withSignedInTv(browser, async tv => {
        await addAlex(tv);
        await tv.page.evaluate(() => {
            const storage = window.appHarness.storage;
            const saved = JSON.parse(storage.getItem("silo.native.accounts.v1")!) as { accounts: { username: string; needsSignIn: boolean }[] };
            for (const row of saved.accounts) if (row.username === "laura") row.needsSignIn = true;
            storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
        });
        await restart(tv);
        await landsOn(tv, PROMPT, "an expired account counts as saved");
        await card(tv, "laura").click();
        await approveCode(tv);
        await landsOn(tv, PICKER, "after signing in");
    });
});

test("Every Time asks which account on a return, and the chosen account opens", async () => {
    await withSignedInTv(browser, async tv => {
        await addAlex(tv);
        household(tv, ["p-owner"]);
        await visibility(tv, true);
        await visibility(tv, false);
        await landsOn(tv, PROMPT, "return");
        await card(tv, "laura").click();
        await tv.page.locator(HOME).waitFor();
        await landsOn(tv, HOME, "laura");
    });
});

test("Change Account opened by hand after the startup question returns to the picker on Back", async () => {
    await withSignedInTv(browser, async tv => {
        await addAlex(tv);
        await restart(tv);
        await landsOn(tv, PROMPT, "launch");
        await card(tv, "alex").click();
        await tv.page.locator(PICKER).waitFor();
        await tv.page.locator('[data-focus="change-server"]').click();
        await tv.page.locator(PROMPT).waitFor();
        await tv.remote(BACK);
        await tv.remote(BACK);
        await tv.page.locator(PROMPT).waitFor({ state: "detached" });
        await landsOn(tv, PICKER, "Back");
        assert.equal(await tv.page.getByRole("dialog", { name: "Exit Auger?" }).count(), 0);
    });
});

test("a return with an unreadable account list falls back to the open account's picker", async () => {
    await withSignedInTv(browser, async tv => {
        await addAlex(tv);
        await visibility(tv, true);
        await tv.page.evaluate(() => { window.appHarness.storage.setItem("silo.native.accounts.v1", "unreadable"); });
        await visibility(tv, false);
        await tv.page.locator(PICKER).waitFor();
        await landsOn(tv, PICKER, "return");
    });
});

for (const [behavior, seconds] of [["afterOneHour", 3600], ["afterTwelveHours", 43200]] as const) {
    test(`${behavior} asks which account at exactly ${seconds} seconds away and not a millisecond earlier`, async () => {
        await withSignedInTv(browser, async tv => {
            await addAlex(tv, true);
            await setBehavior(tv, behavior);
            await restart(tv);
            await landsOn(tv, HOME, "a launch with no time away");
            await pauseTvClock(tv);
            for (const [away, expected] of [[seconds * 1000 - 1, HOME], [seconds * 1000, PROMPT]] as const) {
                await visibility(tv, true);
                await tv.page.clock.setSystemTime(await tv.page.evaluate(() => Date.now()) + away);
                await visibility(tv, false);
                await landsOn(tv, expected, `return after ${away} ms`);
            }
            // The requirement outlives a restart that never recorded another time away.
            await tv.page.evaluate(() => window.appHarness.destroy());
            await forgetAway(tv);
            await tv.page.evaluate(() => window.appHarness.mount());
            await landsOn(tv, PROMPT, "restart before a choice");
            await card(tv, "alex").click();
            await tv.page.locator(PICKER).waitFor();
            assert.equal(await tv.page.locator(HOME).count(), 0, "the remembered profile waits for a choice");
            await tv.page.locator('[data-focus="profile:p-owner"]').click();
            await tv.page.locator(HOME).waitFor();
            for (const [away, expected] of [[seconds * 1000 - 1, HOME], [seconds * 1000, PROMPT]] as const) {
                await visibility(tv, true);
                await tv.page.evaluate(() => window.appHarness.destroy());
                await tv.page.clock.setSystemTime(await tv.page.evaluate(() => Date.now()) + away);
                await visibility(tv, false);
                await tv.page.evaluate(() => window.appHarness.mount());
                await landsOn(tv, expected, `launch after ${away} ms`);
            }
        });
    });
}

test("Automatic, Switch Profile and Change Account opened by hand are unchanged with several accounts", async () => {
    await withSignedInTv(browser, async tv => {
        await addAlex(tv, true);
        await setBehavior(tv, "automatic");
        await visibility(tv, true);
        await visibility(tv, false);
        await landsOn(tv, HOME, "Automatic return");
        await restart(tv);
        await landsOn(tv, HOME, "Automatic launch");
        household(tv, ["p-owner"]);
        await openChangeAccount(tv);
        await card(tv, "alex").click();
        await tv.page.locator(PROMPT).waitFor({ state: "detached" });
        await landsOn(tv, PICKER, "the current account chosen by hand keeps its picker, even with one profile");
        await tv.page.locator('[data-focus="change-server"]').click();
        await tv.page.locator(PROMPT).waitFor();
        await tv.remote(BACK);
        await tv.remote(BACK);
        await tv.page.locator(PICKER).waitFor();
        await landsOn(tv, PICKER, "Back from Change Account opened by hand");
    });
    await withSignedInTv(browser, async tv => {
        await addAlex(tv);
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="switch-profile"]').click();
        await tv.page.locator(PICKER).waitFor();
        await landsOn(tv, PICKER, "Switch Profile");
    });
});

test("one saved account keeps its picker on launch and return with Every Time", async () => {
    await withSignedInTv(browser, async tv => {
        await visibility(tv, true);
        await visibility(tv, false);
        await tv.page.locator(PICKER).waitFor();
        await landsOn(tv, PICKER, "return");
        await restart(tv);
        await tv.page.locator(PICKER).waitFor();
        await landsOn(tv, PICKER, "launch");
    });
});
