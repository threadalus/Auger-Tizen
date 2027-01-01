// The native profile screens, driven by remote keys in Chromium against the fake Silo: choosing,
// unlocking and switching household profiles, and leaving them when the sign-in ends.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser, Locator } from "playwright";
import type { ProfileSummary } from "../../src/contracts/v2/wire.ts";
import { translate } from "../../src/i18n/translate.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { assertPickerFits } from "./support/settingsPicker.ts";
import { pressPin } from "./support/pin.ts";
import { assertSelectLook } from "./support/pressed.ts";
import { ACCOUNT_LIST_KEY, DEVICE_ID_KEY, assertNoKeptProfilePin, savedLastUsedAt } from "./support/profilePinStorage.ts";
import { assertSignOutDialog } from "./support/signOutDialog.ts";
import { suiteBrowser, openTv, readLive, type Tv } from "./support/tv.ts";

const BACK = 10009;
const IME_DONE = 65376;
const KID_PIN = "2468";
const CAP = 0.9685;
const capped = (points: number): string => `${Math.round(points * CAP * 10000) / 10000}px`;

for (const reduced of [false, true]) {
    for (const key of ["profile:p-kid", "add-profile", "change-server", "signout"]) {
        tvTest(`Profiles ${key}: focus, held Select and release (reduced motion: ${reduced})`, async tv => {
            await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
            await picker(tv);
            const tile = key.startsWith("profile:") || key === "add-profile";
            await assertSelectLook(tv, key, { focusScale: reduced ? 1 : tile ? 1.12 : 1.06,
                heldScale: reduced ? 1 : tile ? 1.12 : 1.06, opacity: tile ? 0.8 : 0.7,
                focusMs: reduced ? 0 : 320, ...(tile ? { face: key === "add-profile" ? ".profile-add-circle" : ".profile-face" } : {}) });
            if (key === "profile:p-kid") await screenIs(tv, "pin");
            if (key === "add-profile") await screenIs(tv, "profile-create");
            if (key === "signout") await screenIs(tv, "profiles:signout");
            if (key === "change-server") assert.equal(await tv.screen(), "server-selection");
        });
    }
    for (const key of ["create-submit", "create-header-cancel", "shuffle-avatars", "libraries-retry"]) {
        tvTest(`Create Profile ${key}: focus, held Select and release (reduced motion: ${reduced})`, async tv => {
            tv.fake.profiles.farm_avatars_supported = false;
            await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
            await picker(tv);
            if (key === "libraries-retry") tv.fake.script("/user/libraries", { status: 503 });
            await tv.page.locator('[data-focus="add-profile"]').click();
            await screenIs(tv, "profile-create");
            if (key === "libraries-retry") {
                await tv.page.locator('[data-focus="create-child"]').click();
                await tv.page.locator('[data-focus="libraries-retry"]').waitFor();
            }
            const primary = key === "create-submit";
            if (primary) {
                await tv.page.locator("#create-profile-name").fill("Guest");
                tv.fake.script("/profiles", { status: 409 });
            }
            const avatar = await tv.page.locator('[data-focus="preset:0"] img').getAttribute("src");
            const libraryReads = tv.fake.paths().filter(path => path === "GET /user/libraries").length;
            await assertSelectLook(tv, key, { focusScale: primary ? reduced ? 1 : 1.055 : 1.04,
                heldScale: primary ? reduced ? 1 : 1.055 : 1.04, opacity: primary ? 0.8 : 0.75,
                focusMs: reduced ? 0 : primary ? 320 : 120, pressMs: primary && !reduced ? 120 : 0 });
            if (key.includes("cancel")) await screenIs(tv, "profiles");
            if (primary) {
                await screenIs(tv, "profile-create:alert");
                await shows(tv, "Can't Create Profile");
                assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 1);
            }
            if (key === "shuffle-avatars") assert.notEqual(await tv.page.locator('[data-focus="preset:0"] img').getAttribute("src"), avatar);
            if (key === "libraries-retry") await tv.eventually(async () => tv.fake.paths().filter(path => path === "GET /user/libraries").length === libraryReads + 1, "release retries libraries once");
        });
    }
}

/** MarqueeButtonStyle on tvOS: a focused button fills `Color.siloOnSurface` (#EDEDED) with black ink. */
const APPLE_FOCUSED_BUTTON = ["rgb(237, 237, 237)", "rgb(0, 0, 0)"];

async function focusedButtonColors(tv: Tv, key: string): Promise<string[]> {
    return tv.page.locator(`[data-focus="${key}"]`).evaluate(node => {
        if (!(node instanceof HTMLElement)) throw new Error("footer button missing");
        // The frozen test clock holds the 120ms colour transition at its start. Settle it, then read the focused colours.
        node.style.transition = "none";
        node.blur();
        node.focus();
        const style = getComputedStyle(node);
        return [style.backgroundColor, style.color];
    });
}

tvTest("focused profile footer buttons use Apple's on-surface fill and black ink", async tv => {
    await picker(tv);
    assert.deepEqual(await focusedButtonColors(tv, "change-server"), APPLE_FOCUSED_BUTTON);
    assert.deepEqual(await focusedButtonColors(tv, "signout"), APPLE_FOCUSED_BUTTON);
    tv.fake.passwordChangeRequired = true;
    tv.fake.expireAccessTokens();
    await tv.page.evaluate(() => window.harness.mount());
    await screenIs(tv, "profiles-error");
    assert.deepEqual(await focusedButtonColors(tv, "change-account"), APPLE_FOCUSED_BUTTON, "the reset refusal footer has the same focus fill");
    assert.deepEqual(await focusedButtonColors(tv, "signout"), APPLE_FOCUSED_BUTTON);
});

tvTest("the profile picker uses source-sized circular avatars and centered account chrome", async tv => {
    await tv.page.emulateMedia({ reducedMotion: "reduce" });
    await tv.page.addStyleTag({ content: "* { font-family: SamsungOne; font-weight: 600; }" });
    await picker(tv);
    const geometry = await tv.page.evaluate(() => {
        const avatar = document.querySelector<HTMLElement>('.profile-avatar');
        const grid = document.querySelector<HTMLElement>('.profile-grid');
        const title = document.querySelector<HTMLElement>('.profile-picker-title');
        return { avatars: document.querySelectorAll('.profile-avatar').length, diameter: avatar?.getBoundingClientRect().width,
            columns: grid === null ? [] : getComputedStyle(grid).gridTemplateColumns.split(' '),
            gap: grid === null ? '' : getComputedStyle(grid).columnGap,
            titleSize: title === null ? '' : getComputedStyle(title).fontSize,
            center: title === null ? 0 : title.getBoundingClientRect().x + title.getBoundingClientRect().width / 2,
            font: title === null ? '' : getComputedStyle(title).fontFamily,
            accountWeight: getComputedStyle(document.querySelector('.profile-account')!).fontWeight,
            footerGap: (() => { const buttons = document.querySelectorAll('.profile-footer button'); return buttons[1]!.getBoundingClientRect().left - buttons[0]!.getBoundingClientRect().right; })() };
    });
    assert.equal(geometry.avatars, 2);
    assert.equal(geometry.diameter, 220);
    assert.deepEqual(geometry.columns, ["240px", "240px", "240px"]);
    assert.equal(geometry.gap, "44px");
    assert.equal(geometry.titleSize, capped(64));
    assert.ok(Math.abs(geometry.center - 960) < .02, "the heading is centered within one CSS subpixel");
    assert.equal(geometry.font.startsWith("Inter"), true);
    assert.equal(geometry.accountWeight, "400");
    assert.equal(geometry.footerGap, 20);
    assert.equal(await tv.page.getByText(/^Signed in as /).isVisible(), true);
    assert.equal(await tv.page.getByRole("button", { name: "Change account", exact: true }).isVisible(), true);
    assert.equal(await tv.page.getByRole("button", { name: "Add", exact: true }).isVisible(), true);
});

tvTest("the Change account footer button draws Apple's two-person person.2 glyph", async tv => {
    const footerIcons = (): Promise<(string | null | undefined)[]> => tv.page.evaluate(() => [...document.querySelectorAll(".profile-footer button")].map(button => button.querySelector("svg path")?.getAttribute("d")));
    // The path alone could be hidden or unpainted: the icon must have a box inside its button and a visible stroke in the label's ink.
    const footerIconPaint = (): Promise<unknown[]> => tv.page.evaluate(() => [...document.querySelectorAll(".profile-footer button")].map(button => {
        const icon = button.querySelector("svg");
        if (icon === null) return "no icon";
        const box = icon.getBoundingClientRect();
        const frame = button.getBoundingClientRect();
        const style = getComputedStyle(icon);
        return {
            sized: box.width > 0 && box.height > 0,
            inside: box.left >= frame.left && box.right <= frame.right && box.top >= frame.top && box.bottom <= frame.bottom,
            shown: style.display !== "none" && style.visibility === "visible" && style.opacity === "1",
            // A filled glyph (Sign out) is inked by its path's fill, a line glyph by the stroke.
            inked: (icon.classList.contains("skyline-menu-icon-filled") ? getComputedStyle(icon.querySelector("path") ?? icon).fill : style.stroke) === getComputedStyle(button).color && !/^(none|transparent|rgba\(.*, 0\))$/.test(style.stroke === "none" ? getComputedStyle(icon.querySelector("path") ?? icon).fill : style.stroke),
        };
    }));
    const painted = { sized: true, inside: true, shown: true, inked: true };
    const expected = [
        "M8 3A4 4 0 1 1 8 11 4 4 0 0 1 8 3ZM1 22V18C1 12 15 12 15 18V22M18 4A4 4 0 0 1 18 12M19 15C23 15 23 19 23 22",
        // rectangle.portrait.and.arrow.forward: a closed rounded box with a gap for its arrow.
        "M18.52 8.6V3.97A4.64 4.64 0 0 0 13.87 -.67H2.02A4.64 4.64 0 0 0 -2.63 3.97V20.03A4.64 4.64 0 0 0 2.02 24.67H13.87A4.64 4.64 0 0 0 18.52 20.03V15.37H15.79V20.09A2 2 0 0 1 13.79 22.09H2.08A2 2 0 0 1 .07 20.09V3.91A2 2 0 0 1 2.08 1.91H13.79A2 2 0 0 1 15.79 3.91V8.6Z",
    ];
    await picker(tv);
    assert.deepEqual(await footerIcons(), ["M4 16 16 4 20 8 8 20 3 21ZM13 7 17 11", ...expected], "Manage shows a pencil; Change account shows two people, not a server stack; Sign out shows Apple's box and arrow");
    assert.deepEqual(await footerIconPaint(), [painted, painted, painted], "all three footer icons are drawn inside their buttons");
    tv.fake.passwordChangeRequired = true;
    tv.fake.expireAccessTokens();
    await tv.page.evaluate(() => window.harness.mount());
    await screenIs(tv, "profiles-error");
    assert.deepEqual(await footerIcons(), expected, "the reset refusal reuses the picker's footer");
    assert.deepEqual(await footerIconPaint(), [painted, painted], "the reset refusal draws both footer icons");
    assert.equal(await tv.focused(), "change-account");
});

tvTest("profile rows stay still when focus moves on Who's watching", async tv => {
    await tv.page.emulateMedia({ reducedMotion: "reduce" });
    tv.fake.profiles = { ...tv.fake.profiles, items: Array.from({ length: 6 }, (_, index) => profile(`p-${index}`, `Profile ${index}`)) };
    await picker(tv);
    const rows = () => readLive(tv, () => {
        const first = document.querySelector<HTMLElement>('[data-focus="profile:p-0"]');
        const add = document.querySelector<HTMLElement>('[data-focus="add-profile"]');
        if (first === null || add === null) return null;
        return {
            first: first.getBoundingClientRect().y,
            add: add.getBoundingClientRect().y,
            firstHeight: first.offsetHeight,
            addHeight: add.offsetHeight,
        };
    }, undefined, value => value.first > 0 && value.add > value.first, "settled profile rows");
    const before = await rows();
    assert.equal(await tv.focused(), "profile:p-0");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "add-profile");
    const after = await rows();
    assert.ok(Math.abs(after.first - before.first) < 0.5, `the first row moved ${after.first - before.first}`);
    assert.ok(Math.abs(after.add - before.add) < 0.5, `the second row moved ${after.add - before.add}`);
    assert.ok(Math.abs(after.firstHeight - after.addHeight) < 1, `focused tile ${after.addHeight}px, other tile ${after.firstHeight}px`);
});

tvTest("a focused profile tile follows ProfileTile: the name drops by an offset and the ring sits behind the badges", async tv => {
    await picker(tv);
    const read = (): Promise<{ readonly titleY: number; readonly gridHeight: number }> => tv.page.evaluate(() => ({
        titleY: document.querySelector(".profile-picker-title")!.getBoundingClientRect().y,
        gridHeight: document.querySelector<HTMLElement>(".profile-grid")!.offsetHeight,
    }));
    await tv.page.locator('[data-focus="change-server"]').focus();
    const unfocused = await read();
    await tv.page.locator('[data-focus="profile:p-owner"]').focus();
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "profile:p-kid", "focus moves to the next profile");
    const focused = await read();
    assert.equal(focused.gridHeight, unfocused.gridHeight, "a focused tile does not grow the grid");
    assert.ok(Math.abs(focused.titleY - unfocused.titleY) < 0.5, `the picker moved ${focused.titleY - unfocused.titleY}px`);
    const tile = await tv.page.locator('[data-focus="profile:p-kid"]').evaluate(node => {
        if (!(node instanceof HTMLElement)) throw new Error("tile missing");
        const face = node.querySelector(".profile-face")!;
        const name = node.querySelector<HTMLElement>(".profile-name")!;
        const kids = node.querySelector(".profile-child")!;
        const lock = node.querySelector(".profile-lock")!;
        // The frozen test clock holds transitions at their start. Settle the name, then read it.
        name.style.transition = "none";
        node.blur();
        node.focus();
        const ring = getComputedStyle(face, "::after");
        // Hit testing follows paint order: 9 px left of the face lies inside the ring at either scale, and lands on the
        // face (its ::after) only while the ring paints above the picker's background.
        const box = face.getBoundingClientRect();
        const ringHit = document.elementFromPoint(box.left - 9, box.top + box.height / 2) === face;
        const glyph = getComputedStyle(lock, "::before");
        return {
            label: node.getAttribute("aria-label"),
            drop: getComputedStyle(name).transform,
            nameColor: getComputedStyle(name).color,
            ring: [ring.zIndex, ring.borderTopColor, ring.opacity, ringHit],
            kids: [getComputedStyle(kids).height, getComputedStyle(kids).fontWeight, getComputedStyle(kids).borderRadius],
            lock: [getComputedStyle(lock).backgroundColor, glyph.left, glyph.top, glyph.width, glyph.height, glyph.backgroundColor],
        };
    });
    assert.equal(tile.label, "Kid, PIN protected, Kids profile");
    assert.equal(tile.drop, "matrix(1, 0, 0, 1, 0, 18)");
    assert.equal(tile.nameColor, "rgb(237, 237, 237)");
    assert.deepEqual(tile.ring, ["-1", "rgb(237, 237, 237)", "1", true]);
    assert.deepEqual(tile.kids, ["36px", "800", "18px"]);
    assert.deepEqual(tile.lock, ["rgb(28, 28, 30)", "19px", "27px", "18px", "13px", "rgba(237, 237, 237, 0.75)"]);
    assert.equal(await tv.page.locator('[data-focus="add-profile"] .profile-name').textContent(), "Add");
    // Reduced motion drops the focus transform, so only the face's own stacking context keeps the ring painted.
    await tv.page.emulateMedia({ reducedMotion: "reduce" });
    const reducedRingHit = await tv.page.locator('[data-focus="profile:p-kid"] .profile-face').evaluate(face => {
        const box = face.getBoundingClientRect();
        const ring = getComputedStyle(face, "::after");
        // Hit testing ignores opacity, so the ring's paint is read as well.
        return [getComputedStyle(face).transform, ring.opacity, ring.borderTopColor, ring.borderTopWidth, document.elementFromPoint(box.left - 9, box.top + box.height / 2) === face];
    });
    assert.deepEqual(reducedRingHit, ["none", "1", "rgb(237, 237, 237)", "6px", true], "the ring stays visible without the focus scale");
});

const browser = suiteBrowser();
after(async () => {
    await browser.close();
});

function tvTest(name: string, body: (tv: Tv) => Promise<void>, time?: number): void {
    test(name, async () => {
        const tv = await openTv(browser, { profiles: true, styles: "application", ...(time === undefined ? {} : { time }) });
        try {
            await body(tv);
            assert.deepEqual(tv.console, [], "the page logs nothing");
        } finally {
            await tv.page.context().close();
        }
    });
}

async function shows(tv: Tv, text: string): Promise<void> {
    await tv.page.getByText(text).first().waitFor();
}

async function screenIs(tv: Tv, name: string): Promise<void> {
    await tv.page.locator(`[data-screen="${name}"]`).waitFor();
}

/** Connects and approves a code; the profile screens start once sign-in hands off. */
async function signIn(tv: Tv): Promise<void> {
    await tv.page.fill("#signin-address", "silo.example.test");
    // The TV keyboard's Done moves from the address to Connect; Down reaches Advanced options.
    await tv.remote(IME_DONE);
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "code");
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    tv.fake.approve(code);
    await tv.jump(5000);
    // "Signed in as …" holds for a second before sign-in moves on.
    await tv.jump(1000);
}

async function picker(tv: Tv): Promise<void> {
    await signIn(tv);
    await screenIs(tv, "profiles");
}

function handed(tv: Tv): Promise<{ readonly id: string; readonly generation: number }[]> {
    return tv.page.evaluate(() => window.harness.profiles);
}

async function handedCount(tv: Tv, count: number): Promise<void> {
    await tv.eventually(async () => (await handed(tv)).length === count, `${count} profile handoffs`);
}

function pinChecks(tv: Tv): number {
    return tv.fake.paths().filter((path) => path === "POST /profiles/p-kid/verify-pin").length;
}

/** Presses each digit's on-screen key; the fourth digit sends the PIN. */
async function enterPin(tv: Tv, pin: string): Promise<void> {
    assert.equal(await tv.screen(), "pin");
    await pressPin(tv.page, pin);
}

async function openKid(tv: Tv): Promise<void> {
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "profile:p-kid");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "pin");
}

function profile(id: string, name: string): Record<string, unknown> {
    const items = fixture("list_profiles_ok").items;
    const owner: unknown = Array.isArray(items) ? items[0] : undefined;
    if (typeof owner !== "object" || owner === null) {
        throw new Error("the fixture has no profile");
    }
    return { ...owner, id, name, has_pin: false, is_primary: false };
}

tvTest("long profile names use a single line and retain distinct accessible names", async (tv) => {
    const names = ["Alexandra Elizabeth Smith", "Alexandra Elizabeth Jones"];
    tv.fake.profiles = { ...tv.fake.profiles, items: names.map((name, index) => profile(`long-${index}`, name)) };
    await picker(tv);
    const geometry = await tv.page.locator('[data-focus^="profile:"] .profile-name').evaluateAll((nodes) => nodes.map((node) => ({
        height: node.clientHeight,
        fullHeight: node.scrollHeight,
        width: node.clientWidth,
        fullWidth: node.scrollWidth,
        overflow: getComputedStyle(node).overflow,
        textOverflow: getComputedStyle(node).textOverflow,
    })));
    assert.equal(geometry.length, 2);
    for (const name of geometry) {
        assert.ok(name.fullHeight <= name.height, "the name stays on one line");
        assert.equal(name.textOverflow, "ellipsis");
    }
    for (const name of names) assert.equal(await tv.page.getByRole("button", { name, exact: true }).isVisible(), true);
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "profile:long-1");
});

tvTest("a profile without a PIN is chosen with the remote and handed to browse; Back on the first choice reaches the app", async (tv) => {
    const list = tv.fake.hold("/profiles");
    await signIn(tv);
    await screenIs(tv, "profiles-loading");
    assert.equal(await tv.focused(), "profiles-loading", "the loading screen has a focus target");
    assert.equal(await tv.page.locator('[data-focus="signout"]').count(), 0);
    assert.equal(await tv.page.getByText("Who's watching?", { exact: true }).count(), 0);
    await shows(tv, "Loading profiles...");
    await tv.page.locator(".profile-loading-wordmark").waitFor({ state: "visible" });
    const profileWordmark = await tv.page.locator(".profile-loading-wordmark").evaluate(node => {
        const img = node instanceof HTMLImageElement ? node : null;
        return { visible: img !== null && img.offsetParent !== null, src: img?.getAttribute("src"), loaded: img !== null && img.complete && img.naturalWidth > 0 };
    });
    assert.deepEqual(profileWordmark, { visible: true, src: "img/auger-wordmark.png", loaded: true });
    list.release();
    await screenIs(tv, "profiles");
    await shows(tv, "Who's watching?");
    assert.equal(await tv.focused(), "profile:p-owner");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "profile:p-kid");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "add-profile");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "add-profile", "focus stops at the row's end");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "signout");
    await tv.remote(38);
    assert.equal(await tv.focused(), "add-profile", "Up (including remote hardware Up) returns to the originating tile");
    await tv.page.keyboard.press("ArrowLeft");
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.focused(), "profile:p-owner");
    await tv.remote(BACK);
    assert.equal(await tv.page.evaluate(() => window.harness.lastKeyPrevented), false, "no profile to go back to: the app handles Back");

    await tv.page.keyboard.press("Enter");
    await handedCount(tv, 1);
    assert.equal((await handed(tv))[0]?.id, "p-owner");
    assert.equal(await tv.screen(), "browse");
    assert.equal(await tv.page.locator("[data-screen]").count(), 1, "the profile screens are gone");
    assert.equal(await tv.page.evaluate(() => window.harness.probe()), "painted");
    const probe = tv.fake.requests.filter((request) => request.path === "/catalog/probe").pop();
    assert.equal(probe?.headers["x-profile-id"], "p-owner");
});

tvTest("a large household wraps into rows that Up and Down move between", async (tv) => {
    const names = ["Ann", "Ben", "Cat", "Dan", "Eve", "Fay", "Gus"];
    tv.fake.profiles = { ...tv.fake.profiles, items: names.map((name, index) => profile(`p-${index + 1}`, name)) };
    await picker(tv);
    assert.equal(await tv.focused(), "profile:p-1");
    await tv.page.keyboard.press("ArrowRight");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "add-profile", "Down keeps the column where the next row has one");
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.focused(), "profile:p-7");
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.focused(), "profile:p-7", "Left does not wrap to the row above");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "change-server");
    await tv.page.keyboard.press("ArrowUp");
    await tv.page.keyboard.press("ArrowUp");
    assert.equal(await tv.focused(), "profile:p-1");
});

const PIN_COLLISION_TIME = 1767246800000;
const CLEAN_TIME = 1767247000000;
const CREDENTIAL_ALIAS = "silo.native.v1.1234abcd.a";
const localAccountId = "abcdef012468abcdef0123456789abcd";
const cleanAccountId = "a".repeat(32);
const escapedPin = "\\u0032\\u0034\\u0036\\u0038";
const savedAccount = {
    id: localAccountId, baseUrl: "https://silo.invalid", serverId: "server", accountId: "account",
    username: "viewer", profileCount: 2, needsSignIn: false, lastUsedAt: PIN_COLLISION_TIME,
};
const savedCredential = {
    v: 1, generation: 1, baseUrl: "https://silo.invalid", serverId: "server", accountId: "account",
    username: "viewer", accessToken: "test-access", refreshToken: "test-refresh",
    accessExpiresAt: PIN_COLLISION_TIME, signInEpoch: "0123456789abcdef0123456789ab2468",
};
const accountList = (row: object = savedAccount, selected: string | number = localAccountId): string => JSON.stringify({ accounts: [row], selected });

test("the PIN storage assertion accepts coincidental digits in generated Account and credential values", () => {
    assertNoKeptProfilePin(KID_PIN, {
        dom: "<html></html>",
        publicEntries: [[ACCOUNT_LIST_KEY, accountList()]],
        protectedEntries: [[CREDENTIAL_ALIAS, JSON.stringify(savedCredential)]],
    });
});

test("the PIN storage assertion accepts a generated Account ID and selection with JSON escapes", () => {
    assertNoKeptProfilePin(KID_PIN, {
        dom: "",
        publicEntries: [[ACCOUNT_LIST_KEY, accountList().replaceAll(localAccountId, localAccountId.replace(KID_PIN, escapedPin))]],
        protectedEntries: [],
    });
});

const publicPinCases = [
    ["a public string", "silo.native.other", JSON.stringify(`marker-${KID_PIN}`), "public storage"],
    ["a non-JSON value", ACCOUNT_LIST_KEY, `marker-${KID_PIN}`, "public storage account list"],
    ["a bare timestamp", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, lastUsedAt: +KID_PIN }), "public storage account list.accounts[0].lastUsedAt"],
    ["a timestamp string", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, id: cleanAccountId, lastUsedAt: String(PIN_COLLISION_TIME) }, cleanAccountId), "public storage account list.accounts[0].lastUsedAt"],
    ["a short local ID", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, id: KID_PIN }, KID_PIN), "public storage account list.accounts[0].id"],
    ["an unpaired local ID", ACCOUNT_LIST_KEY, accountList(savedAccount, cleanAccountId), "public storage account list.accounts[0].id"],
    ["an unpaired selected ID", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, id: cleanAccountId }), "public storage account list.selected"],
    ["an unexpected Account shape", ACCOUNT_LIST_KEY, accountList({ lastUsedAt: PIN_COLLISION_TIME }), "public storage account list.accounts[0].lastUsedAt"],
    ["an invalid selection beside a timestamp", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, id: cleanAccountId }, 1), "public storage account list.accounts[0].lastUsedAt"],
    ["an invalid Profile limit beside a timestamp", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, id: cleanAccountId, maxProfiles: "2" }, cleanAccountId), "public storage account list.accounts[0].lastUsedAt"],
    ["an invalid timestamp beside a local ID", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, lastUsedAt: "yesterday" }), "public storage account list.accounts[0].id"],
    ["a timestamp in a different record", "silo.native.other", accountList({ ...savedAccount, id: cleanAccountId }, cleanAccountId), "public storage.accounts[0].lastUsedAt"],
    ["a public Account username", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, username: `marker-${KID_PIN}` }), "public storage account list.accounts[0].username"],
    ["a numeric Profile count", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, profileCount: +KID_PIN }), "public storage account list.accounts[0].profileCount"],
    ["a misplaced last-used time", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, extra: { lastUsedAt: PIN_COLLISION_TIME } }), "public storage account list.accounts[0][field 9].lastUsedAt"],
    ["an unknown property name", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, [`marker-${KID_PIN}`]: true }), "public storage account list.accounts[0][field 9] (property name)"],
    ["a duplicate property", ACCOUNT_LIST_KEY, accountList().replace('"username":', `"username":"marker-${KID_PIN}","username":`), "public storage account list"],
    ["an escaped PIN in a duplicate property", ACCOUNT_LIST_KEY, accountList({ ...savedAccount, id: cleanAccountId, lastUsedAt: CLEAN_TIME }, cleanAccountId).replace('"username":', `"username":"${escapedPin}","username":`), "public storage account list"],
] as const;

for (const [description, key, raw, location] of publicPinCases) {
    test(`the PIN storage assertion rejects ${description}`, () => {
        assert.throws(() => assertNoKeptProfilePin(KID_PIN, {
            dom: "", publicEntries: [[key, raw]], protectedEntries: [],
        }), { message: `Profile PIN found in ${location}` });
    });
}

const protectedPinCases = [
    ["another protected string", CREDENTIAL_ALIAS, { ...savedCredential, refreshToken: `marker-${KID_PIN}` }, "protected storage credential.refreshToken"],
    ["a bare expiry time", CREDENTIAL_ALIAS, { ...savedCredential, accessExpiresAt: +KID_PIN }, "protected storage credential.accessExpiresAt"],
    ["a fractional expiry time", CREDENTIAL_ALIAS, { ...savedCredential, accessExpiresAt: PIN_COLLISION_TIME + 0.5 }, "protected storage credential.accessExpiresAt"],
    ["a short sign-in epoch", CREDENTIAL_ALIAS, { ...savedCredential, signInEpoch: KID_PIN }, "protected storage credential.signInEpoch"],
    ["a non-hex sign-in epoch", CREDENTIAL_ALIAS, { ...savedCredential, signInEpoch: `z${savedCredential.signInEpoch.slice(1)}` }, "protected storage credential.signInEpoch"],
    ["a sign-in epoch under a different alias", "silo.profile.fixture", { ...savedCredential, accessExpiresAt: CLEAN_TIME }, "protected storage.signInEpoch"],
    ["an unexpected credential shape", CREDENTIAL_ALIAS, { signInEpoch: savedCredential.signInEpoch }, "protected storage credential.signInEpoch"],
    ["a missing expiry beside a sign-in epoch", CREDENTIAL_ALIAS, { ...savedCredential, accessExpiresAt: undefined }, "protected storage credential.signInEpoch"],
    ["an invalid expiry beside a sign-in epoch", CREDENTIAL_ALIAS, { ...savedCredential, accessExpiresAt: 1.5 }, "protected storage credential.signInEpoch"],
    ["an empty required credential field beside a sign-in epoch", CREDENTIAL_ALIAS, { ...savedCredential, accessExpiresAt: CLEAN_TIME, accessToken: "" }, "protected storage credential.signInEpoch"],
    ["an invalid role beside a sign-in epoch", CREDENTIAL_ALIAS, { ...savedCredential, accessExpiresAt: CLEAN_TIME, role: 1 }, "protected storage credential.signInEpoch"],
    ["an invalid sign-in epoch beside an expiry", CREDENTIAL_ALIAS, { ...savedCredential, signInEpoch: null }, "protected storage credential.accessExpiresAt"],
    ["an unknown protected field", CREDENTIAL_ALIAS, { ...savedCredential, extra: `marker-${KID_PIN}` }, "protected storage credential[field 11]"],
] as const;

for (const [description, alias, record, location] of protectedPinCases) {
    test(`the PIN storage assertion rejects ${description}`, () => {
        assert.throws(() => assertNoKeptProfilePin(KID_PIN, {
            dom: "", publicEntries: [], protectedEntries: [[alias, JSON.stringify(record)]],
        }), { message: `Profile PIN found in ${location}` });
    });
}

test("the PIN storage assertion rejects a PIN in page content", () => {
    assert.throws(() => assertNoKeptProfilePin(KID_PIN, {
        dom: `<input value="${KID_PIN}">`, publicEntries: [], protectedEntries: [],
    }), { message: "Profile PIN found in page content" });
});

test("the PIN storage assertion checks every stored value for the Profile proof", () => {
    const proof = "pvt-fixture";
    const cases = [
        { publicEntries: [[DEVICE_ID_KEY, proof]], protectedEntries: [], location: "public storage device ID" },
        { publicEntries: [[ACCOUNT_LIST_KEY, accountList({ ...savedAccount, id: cleanAccountId, lastUsedAt: proof }, cleanAccountId)]], protectedEntries: [], location: "public storage account list.accounts[0].lastUsedAt" },
        { publicEntries: [], protectedEntries: [[CREDENTIAL_ALIAS, JSON.stringify({ ...savedCredential, signInEpoch: proof })]], location: "protected storage credential.signInEpoch" },
        { publicEntries: [], protectedEntries: [["silo.profile.fixture", proof]], location: "protected storage" },
    ] as const;
    for (const { publicEntries, protectedEntries, location } of cases) {
        assert.throws(() => assertNoKeptProfilePin(KID_PIN, { dom: "", publicEntries, protectedEntries }),
            { message: `Profile proof found in ${location}` });
    }
});

const wrongPinTest = "wrong PINs are reported, never kept or resent, and the right PIN unlocks the profile";
tvTest(wrongPinTest, verifyWrongPin);
tvTest(`${wrongPinTest} (saved timestamp contains the PIN digits)`, tv => verifyWrongPin(tv, true), PIN_COLLISION_TIME);

async function verifyWrongPin(tv: Tv, expectTimestampCollision = false): Promise<void> {
    await tv.page.evaluate(() => {
        window.harness.storage.setItem("silo.native.deviceId", "01232468-89ab-4cde-8fab-0123456789ab");
    });
    await picker(tv);
    const deviceIdBeforePin = await tv.page.evaluate(() => window.harness.storage.getItem("silo.native.deviceId"));
    assert.ok(deviceIdBeforePin === "01232468-89ab-4cde-8fab-0123456789ab", "sign-in retains the synthetic install identity containing the PIN digits");
    await openKid(tv);
    await tv.page.getByRole("heading", { name: "Kid", exact: true }).waitFor();
    await pressPin(tv.page, "000");
    assert.equal(pinChecks(tv), 0, "nothing is sent before the fourth digit");

    await pressPin(tv.page, "0");
    await shows(tv, "Wrong PIN. Try again.");
    assert.equal(await tv.focused(), "0", "an asynchronous error does not move focus");
    assert.equal(await tv.page.locator(".pin-dot-filled").count(), 4, "the dots show the rejection in red");
    assert.equal(await tv.page.locator(".pin-dots-error").count(), 1);
    assert.equal(await tv.page.locator(".signin-shake").count(), 1);
    assert.equal(pinChecks(tv), 1);
    await pressPin(tv.page, "1");
    assert.equal(await tv.page.locator(".pin-dots-error").count(), 0, "a new digit ends the red dots");
    assert.equal(await tv.page.locator(".pin-dot-filled").count(), 1, "the entry starts again");
    await tv.page.keyboard.press("Escape");

    await enterPin(tv, KID_PIN);
    await handedCount(tv, 1);
    assert.equal((await handed(tv))[0]?.id, "p-kid");
    assert.equal(pinChecks(tv), 2, "each PIN is sent once");
    assert.equal(await tv.page.evaluate(() => window.harness.probe()), "painted");
    const probe = tv.fake.requests.filter((request) => request.path === "/catalog/probe").pop();
    assert.equal(probe?.headers["x-profile-id"], "p-kid");
    assert.ok(probe?.headers["x-profile-token"]?.startsWith("pvt-"), "the proof goes with the profile");

    const kept = await tv.page.evaluate(() => {
        return {
            dom: document.documentElement.outerHTML,
            publicEntries: [...window.harness.storage.items],
            protectedEntries: [...(window.harness.keyManager?.items ?? [])],
        };
    });
    if (expectTimestampCollision) {
        const accounts = kept.publicEntries.find(([key]) => key === ACCOUNT_LIST_KEY)?.[1];
        assert.ok(String(savedLastUsedAt(accounts)).includes(KID_PIN), "the saved last-used time contains the test PIN digits");
    }
    assert.ok(kept.publicEntries.find(([key]) => key === DEVICE_ID_KEY)?.[1] === deviceIdBeforePin, "unlock leaves the public device ID unchanged");
    assertNoKeptProfilePin(KID_PIN, kept);
}

tvTest("a lockout's Retry-After is shown and honored without sending checks, then the PIN works", async (tv) => {
    await picker(tv);
    await openKid(tv);
    for (let attempt = 1; attempt <= 5; attempt++) {
        await enterPin(tv, "0000");
        await shows(tv, "Wrong PIN. Try again.");
        assert.equal(pinChecks(tv), attempt);
        assert.equal(await tv.focused(), "0");
    }
    await enterPin(tv, KID_PIN);
    await shows(tv, "Too many incorrect PINs. Try again in 5 minutes.");
    assert.equal(pinChecks(tv), 6);

    await tv.jump(240 * 1000);
    await enterPin(tv, KID_PIN);
    await shows(tv, "Too many incorrect PINs. Try again in 1 minute.");
    assert.equal(pinChecks(tv), 6, "no check is sent while locked");

    await tv.jump(60 * 1000);
    await enterPin(tv, KID_PIN);
    await handedCount(tv, 1);
    assert.equal(pinChecks(tv), 7);
});

tvTest("a PIN check with no answer, or a busy server, asks for the PIN again instead of resending it", async (tv) => {
    await picker(tv);
    await openKid(tv);
    tv.fake.dropNextAnswer("/profiles/p-kid/verify-pin");
    await enterPin(tv, KID_PIN);
    await shows(tv, "No answer from the server. Check the TV's internet connection, then enter the PIN again.");
    assert.equal(pinChecks(tv), 1);
    tv.fake.script("/profiles/p-kid/verify-pin", { status: 503, headers: { "Content-Type": "application/problem+json", "Retry-After": "30" }, body: fixture("rate_limited") });
    await enterPin(tv, KID_PIN);
    await shows(tv, "The server is busy. Wait 30 seconds, then enter the PIN again.");
    assert.equal(pinChecks(tv), 2);
    assert.equal((await handed(tv)).length, 0);
});

tvTest("focus stays on the pad while a PIN is checked and after the answer, and Cancel then leaves", async tv => {
    await picker(tv);
    await openKid(tv);
    const check = tv.fake.hold("/profiles/p-kid/verify-pin", true);
    await enterPin(tv, "0000");
    await tv.page.locator(".pin-status .marquee-spinner").waitFor();
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "delete", "the keys stay focusable while the PIN is checked");
    check.release();
    await shows(tv, "Wrong PIN. Try again.");
    assert.equal(await tv.focused(), "delete", "the answer does not move focus");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "cancel");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "profile:p-kid", "focus returns to the profile it left");
    assert.equal(pinChecks(tv), 1);
});

tvTest("Back, Cancel and further digits wait while a PIN is checked, then the answer unlocks the profile", async tv => {
    await picker(tv);
    await openKid(tv);
    const check = tv.fake.hold("/profiles/p-kid/verify-pin", true);
    await enterPin(tv, KID_PIN);
    await tv.page.locator(".pin-status .marquee-spinner").waitFor();
    await pressPin(tv.page, "9");
    await tv.remote(BACK);
    await tv.page.locator('[data-focus="cancel"]').click();
    assert.equal(await tv.screen(), "pin", "the PIN prompt stays until the server answers");
    assert.equal(await tv.page.locator(".pin-dot-filled").count(), 4);
    assert.equal(pinChecks(tv), 1, "nothing more is sent while a check is out");
    check.release();
    await handedCount(tv, 1);
    assert.deepEqual((await handed(tv)).map((entry) => entry.id), ["p-kid"]);
    assert.equal(await tv.page.evaluate(() => window.harness.probe()), "painted");
});

tvTest("switching ends the old profile's work before the PIN, its late answers never paint, and Back keeps the root picker", async (tv) => {
    await picker(tv);
    await tv.page.keyboard.press("Enter");
    await handedCount(tv, 1);
    const read = tv.fake.hold("/catalog/probe", true);
    const late = tv.page.evaluate(() => window.harness.probe());
    await tv.eventually(async () => tv.fake.paths().includes("GET /catalog/probe"), "the owner's read to start");

    await tv.page.evaluate(() => window.harness.switchProfile());
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "profile:p-owner", "the current profile is focused");
    assert.equal(await tv.page.evaluate(() => window.harness.profileEnded(0)), false, "opening the picker alone changes nothing");
    await openKid(tv);
    assert.equal(await tv.page.evaluate(() => window.harness.profileEnded(0)), true, "the owner stops acting as soon as the switch starts");
    read.release();
    assert.notEqual(await late, "painted");
    assert.equal(await tv.page.locator("#browse-probe").count(), 0, "the owner's late answer paints nothing");

    await enterPin(tv, KID_PIN);
    await handedCount(tv, 2);
    const [owner, kid] = await handed(tv);
    assert.equal(kid?.id, "p-kid");
    assert.ok(owner !== undefined && kid !== undefined && kid.generation > owner.generation);

    await tv.page.evaluate(() => window.harness.switchProfile());
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "profile:p-kid");
    await tv.remote(BACK);
    await screenIs(tv, "profiles");
    assert.equal((await handed(tv)).length, 2, "root Back never hands the old profile back to Browse");
    assert.equal(await tv.page.evaluate(() => window.harness.profileEnded(1)), false);
    assert.equal(pinChecks(tv), 1, "Back asked for no PIN");
});

tvTest("a changed PIN ends the profile's proof; the TV asks for the new PIN and refuses the old one", async (tv) => {
    await picker(tv);
    await openKid(tv);
    await enterPin(tv, KID_PIN);
    await handedCount(tv, 1);
    tv.fake.changePin("p-kid", "1357");
    assert.notEqual(await tv.page.evaluate(() => window.harness.probe()), "painted");
    await screenIs(tv, "pin");
    await shows(tv, "The PIN for this profile changed, or its unlock ended. Enter the PIN again.");
    assert.equal(await tv.page.evaluate(() => window.harness.profileEnded(0)), true);
    assert.equal(await tv.page.locator('[data-screen="browse"]').count(), 0, "the profile's content is gone");

    await enterPin(tv, KID_PIN);
    await shows(tv, "Wrong PIN. Try again.");
    await enterPin(tv, "1357");
    await handedCount(tv, 2);
    assert.equal(await tv.page.evaluate(() => window.harness.probe()), "painted");
});

const SIGN_OUT_TITLE = "Sign out of laura on this server?";
/** Apple tvOS last-account sign-out (`signOutMessage`), with this TV in place of Apple TV. */
const SIGN_OUT_REMOVES_SERVER = "This account's profiles and settings leave this TV, and this server will be removed from it.";
const SIGN_OUT_KEEPS_SERVER = "This account's profiles and settings leave this TV. The server stays saved, so you can sign in again.";

tvTest("Sign out on Who's watching asks with Apple's copy, and Cancel or Back returns to Sign out", async (tv) => {
    await picker(tv);
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "signout");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles:signout");
    await tv.page.getByRole("heading", { name: SIGN_OUT_TITLE }).waitFor();
    await tv.page.getByText(SIGN_OUT_REMOVES_SERVER, { exact: true }).waitFor();
    assert.equal(await tv.focused(), "cancel-signout");
    await assertSignOutDialog(tv.page, SIGN_OUT_TITLE);
    assert.equal(await tv.page.locator('[data-screen="profiles:signout"] .profile-picker-title').textContent(), "Who's watching?", "the picker stays under the dialog");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "confirm-signout");
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.focused(), "cancel-signout", "focus stays inside the dialog");
    assert.equal(tv.fake.revokedSessions.size, 0, "opening the confirmation does not sign out");

    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "signout");
    assert.equal(tv.fake.revokedSessions.size, 0);

    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles:signout");
    await tv.remote(BACK);
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "signout");
    assert.equal(tv.fake.revokedSessions.size, 0, "Back dismisses the confirmation");

    await tv.page.keyboard.press("Enter");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "confirm-signout");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "entry");
    await shows(tv, "Signed out on this TV.");
    assert.equal(tv.fake.revokedSessions.size, 1);
    assert.equal((await handed(tv)).length, 0);
});

tvTest("Sign out on Who's watching keeps the server when another account on it remains", async (tv) => {
    await picker(tv);
    await tv.page.evaluate(() => {
        const storage = window.harness.storage;
        const saved = JSON.parse(storage.getItem("silo.native.accounts.v1") ?? "null") as { accounts: Record<string, unknown>[] };
        const first = saved.accounts[0];
        if (first === undefined) throw new Error("signed-in account required");
        saved.accounts.push({ ...first, id: "other-account", accountId: "other-account", username: "Other" });
        storage.setItem("silo.native.accounts.v1", JSON.stringify(saved));
    });
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "signout");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles:signout");
    await tv.page.getByRole("heading", { name: SIGN_OUT_TITLE }).waitFor();
    await tv.page.getByText(SIGN_OUT_KEEPS_SERVER, { exact: true }).waitFor();
    assert.equal(await tv.page.getByText(SIGN_OUT_REMOVES_SERVER, { exact: true }).count(), 0);
    assert.equal(await tv.focused(), "cancel-signout");
    assert.equal(tv.fake.revokedSessions.size, 0, "opening the confirmation does not sign out");
});

tvTest("Sign out revokes the session and clears the TV; signing out while profiles load paints nothing late", async (tv) => {
    const list = tv.fake.hold("/profiles", true);
    await signIn(tv);
    await screenIs(tv, "profiles-loading");
    await tv.page.evaluate(() => window.harness.profileController?.signOut());
    await screenIs(tv, "entry");
    await shows(tv, "Signed out on this TV.");
    list.release();
    await tv.jump(0);
    assert.equal(await tv.screen(), "entry", "the late profile list is ignored");
    assert.deepEqual(await tv.page.evaluate(() => window.harness.signedOut), [{ storage: "cleared", server: "revoked" }]);
    assert.equal(tv.fake.revokedSessions.size, 1);
    assert.equal(await tv.page.evaluate(() => window.harness.keyManager?.items.size), 0);

    await picker(tv);
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "signout");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles:signout");
    await tv.page.keyboard.press("ArrowRight");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "entry");
    assert.equal(tv.fake.revokedSessions.size, 2);
    assert.equal((await handed(tv)).length, 0);
});

tvTest("a routed session expiry abandons a launch choice still being saved", async (tv) => {
    await tv.page.evaluate(() => { window.harness.routesExpiry = true; });
    await picker(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "pin");
    await enterPin(tv, KID_PIN);
    await screenIs(tv, "remember-profile");
    await tv.page.evaluate(() => { window.harness.saveHold = window.harness.keyManager?.holdSaves(); });
    await tv.page.locator('[data-focus="remember"]').click();
    await screenIs(tv, "remember-saving");
    await tv.eventually(async () => (await tv.page.evaluate(() => window.harness.saveHold?.waiting())) === 1, "the unlock to be saved");
    tv.fake.revokeAllSessions();
    tv.fake.expireAccessTokens();
    await tv.page.evaluate(() => window.harness.expire());
    await tv.eventually(async () => await tv.page.evaluate(() => window.harness.expiries) === 1, "the app is told once");
    await tv.page.evaluate(() => window.harness.saveHold?.release());
    await tv.jump(0);
    assert.equal(await tv.screen(), "remember-saving", "the save's answer paints nothing once the app routes the expiry");
    assert.equal((await handed(tv)).length, 0);
});

tvTest("a profile list failure shows the shared error view above the Change account and Sign out footer", async (tv) => {
    tv.fake.script("/profiles", { status: 500 });
    await signIn(tv);
    await screenIs(tv, "profiles-error");
    await shows(tv, "Something went wrong");
    await shows(tv, "The server ran into a problem. Try again in a moment.");
    assert.equal(await tv.focused(), "retry");
    assert.equal(await tv.page.locator('[data-focus="retry"]').innerText(), "Try Again");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "change-account");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "signout");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles:signout");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles-error");
    assert.equal(await tv.focused(), "signout", "Cancel returns to Sign out on the error screen");
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.focused(), "change-account");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.page.locator('[data-screen="server-selection"]').count(), 1);
    assert.equal(tv.fake.revokedSessions.size, 0);
});

tvTest("a 404 failure on profile loading shows Not found with Try Again above the footer and remote Up returns to Retry", async (tv) => {
    tv.fake.script("/profiles", { status: 404 });
    await signIn(tv);
    await screenIs(tv, "profiles-error");
    await shows(tv, "Not found");
    assert.equal(await tv.focused(), "retry");
    assert.equal(await tv.page.locator('[data-focus="retry"]').innerText(), "Try Again");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "change-account");
    await tv.remote(38);
    assert.equal(await tv.focused(), "retry");
});

tvTest("an expired sign-in ends the profile and leads back to sign-in", async (tv) => {
    await picker(tv);
    await tv.page.keyboard.press("Enter");
    await handedCount(tv, 1);
    tv.fake.revokeAllSessions();
    tv.fake.expireAccessTokens();
    assert.notEqual(await tv.page.evaluate(() => window.harness.probe()), "painted");
    await screenIs(tv, "expired");
    await shows(tv, "Your sign-in on this TV ended. Sign in again to continue.");
    assert.equal(await tv.page.evaluate(() => window.harness.profileEnded(0)), true);
    assert.equal(await tv.focused(), "signin");
    assert.equal(await tv.page.evaluate(() => window.harness.keyManager?.items.size), 0);
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "entry");
    await shows(tv, "Signed out on this TV.");
    assert.equal(await tv.page.evaluate(() => window.harness.signedOut[0]?.storage), "cleared");
});

tvTest("signing out keeps a recoverable status focus without sending logout twice", async (tv) => {
    await picker(tv);
    const logout = tv.fake.hold("/auth/logout");
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowRight");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles:signout");
    await tv.page.keyboard.press("ArrowRight");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "signing-out");
    assert.equal(await tv.focused(), "signing-out");
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowUp");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "signing-out");
    assert.equal(tv.fake.paths().filter((path) => path === "POST /auth/logout").length, 1);
    logout.release();
    await screenIs(tv, "entry");
});

tvTest("Sign in again waits for a queued credential clear before leaving profiles", async (tv) => {
    await picker(tv);
    await tv.page.keyboard.press("Enter");
    await handedCount(tv, 1);
    await tv.page.evaluate(() => {
        const { keyManager, server } = window.harness;
        if (keyManager === undefined || server === undefined) {
            throw new Error("protected signed-in session required");
        }
        window.harness.saveHold = keyManager.holdSaves();
        void server.session.refresh();
    });
    await tv.eventually(async () => (await tv.page.evaluate(() => window.harness.saveHold?.waiting())) === 1, "rotation storage to start");
    await tv.page.evaluate(() => { void window.harness.server?.session.logout(); });
    await screenIs(tv, "expired");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.page.evaluate(() => window.harness.signedOut.length), 0, "handoff must wait for the older local clear");
    assert.equal(await tv.page.evaluate(() => window.harness.discoveryRequests), 1);
    await tv.page.evaluate(() => window.harness.saveHold?.release());
    await screenIs(tv, "entry");
    assert.equal(await tv.page.evaluate(() => window.harness.keyManager?.items.size), 0);
    assert.equal(await tv.page.evaluate(() => window.harness.signedOut[0]?.storage), "cleared");
    assert.equal(await tv.page.evaluate(() => window.harness.handoffs.length), 1, "no automatic restore");
});

tvTest("an expired account whose credential cannot be cleared reaches sign-in with the warning", async (tv) => {
    await picker(tv);
    await tv.page.keyboard.press("Enter");
    await handedCount(tv, 1);
    await tv.page.evaluate(() => {
        const { keyManager, storage } = window.harness;
        if (keyManager === undefined) { throw new Error("protected storage required"); }
        keyManager.failRemove = true;
        storage.failSet = true;
    });
    tv.fake.revokeAllSessions();
    tv.fake.expireAccessTokens();
    await tv.page.evaluate(() => window.harness.probe());
    await screenIs(tv, "expired");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => (await tv.page.evaluate(() => window.harness.signedOut.length)) === 1, "the sign-out handoff");
    assert.equal(await tv.page.evaluate(() => window.harness.signedOut[0]?.storage), "failed");
    await screenIs(tv, "entry");
    await shows(tv, "If that account appears after the app restarts, sign out of it.");
    assert.equal(await tv.page.evaluate(() => window.harness.discoveryRequests), 1, "failed cleanup never reconnects automatically");
});

tvTest("an authority callback destroyed by an earlier listener cannot replace its successor", async (tv) => {
    await picker(tv);
    const result = await tv.page.evaluate(async () => {
        const harness = window.harness;
        const server = harness.server;
        const root = document.getElementById("root");
        if (server === undefined || root === null) { throw new Error("profile flow required"); }
        harness.profileController?.destroy();
        let controller: ReturnType<typeof harness.mountProfiles> | undefined;
        const stop = server.session.onAuthorityChange((change) => {
            if (change.reason === "signed_out") {
                controller?.destroy();
                harness.mount({ storage: "cleared", server: "not_signed_in" });
            }
        });
        controller = harness.mountProfiles(root, { server, onSelected: () => undefined, onSignedOut: () => undefined, onChangeServer: () => undefined });
        await server.session.logout();
        stop();
        return { screen: document.querySelector("[data-screen]")?.getAttribute("data-screen"), styled: root.classList.contains("signin") };
    });
    assert.deepEqual(result, { screen: "entry", styled: true });
});

tvTest("repeated profile teardown preserves a successor sign-in screen and its styling", async (tv) => {
    await picker(tv);
    await tv.page.evaluate(() => {
        const harness = window.harness;
        const server = harness.server;
        const root = document.getElementById("root");
        if (server === undefined || root === null) { throw new Error("profile flow required"); }
        harness.profileController?.destroy();
        let complete = (): void => undefined;
        const handedBack = new Promise<void>((resolve) => { complete = resolve; });
        const controller = harness.mountProfiles(root, { server, onSelected: () => undefined, onSignedOut: (notice) => { harness.mount(notice); complete(); }, onChangeServer: () => undefined });
        Reflect.set(window, "__teardownTest", { controller, handedBack });
    });
    await screenIs(tv, "profiles");
    const result = await tv.page.evaluate(async () => {
        const root = document.getElementById("root");
        const state = Reflect.get(window, "__teardownTest") as { controller: { destroy(): void }; handedBack: Promise<void> } | undefined;
        if (root === null || state === undefined) { throw new Error("teardown test setup missing"); }
        const signOut = document.querySelector('[data-focus="signout"]');
        if (!(signOut instanceof HTMLElement)) { throw new Error("sign-out control required"); }
        signOut.click();
        const confirm = document.querySelector('[data-focus="confirm-signout"]');
        if (!(confirm instanceof HTMLElement)) { throw new Error("sign-out confirmation required"); }
        confirm.click();
        await state.handedBack;
        state.controller.destroy();
        return { screen: document.querySelector("[data-screen]")?.getAttribute("data-screen"), styled: root.classList.contains("signin") };
    });
    assert.deepEqual(result, { screen: "entry", styled: true });
});

tvTest("a restored sign-in whose password must be reset shows the refusal on the profile picker", async (tv) => {
    await picker(tv);
    tv.fake.passwordChangeRequired = true;
    tv.fake.expireAccessTokens();
    await tv.page.evaluate(() => window.harness.mount());
    await screenIs(tv, "profiles-error");
    await shows(tv, "Not allowed");
    await shows(tv, "Your password needs to be reset. Use the Silo mobile app or website to set a new one, then come back.");
    assert.equal(await tv.page.evaluate(() => window.harness.handoffs[1]?.restore), "signed_in");
    assert.equal(tv.fake.revokedSessions.size, 0, "the session stays until the password is reset elsewhere");
    assert.equal(await tv.page.evaluate(() => window.harness.keyManager?.items.size), 1);
    assert.equal(await tv.focused(), "change-account");
    await tv.page.keyboard.press("ArrowUp");
    assert.equal(await tv.focused(), "retry");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "change-account");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "signout");
    await tv.page.keyboard.press("ArrowLeft");
    const loads = tv.fake.paths().filter((path) => path === "GET /profiles").length;
    await tv.page.keyboard.press("ArrowUp");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles-error");
    assert.equal(await tv.focused(), "change-account", "a retry that is still refused focuses Change account");
    assert.ok(tv.fake.paths().filter((path) => path === "GET /profiles").length > loads);
    assert.equal((await handed(tv)).length, 0, "no profile is chosen");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "signout");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles:signout");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles-error");
    await shows(tv, "Not allowed");
    assert.equal(await tv.focused(), "signout", "Cancel returns to Sign out on the refusal");
    assert.equal(tv.fake.revokedSessions.size, 0);
    await tv.page.getByRole("button", { name: "Change account", exact: true }).click();
    assert.equal(await tv.page.locator('[data-screen="server-selection"]').count(), 1);
    assert.equal(tv.fake.revokedSessions.size, 0, "changing account does not sign this one out");
});

for (const count of [0, 4, 5, 6, 7]) {
    tvTest(`${count + 1} picker tiles keep every column reachable from the footer`, async tv => {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        tv.fake.profiles = { ...tv.fake.profiles, items: Array.from({ length: count }, (_, index) => profile(`p-${index}`, `Profile ${index}`)) };
        await picker(tv);
        const keys = [...Array.from({ length: count }, (_, index) => `profile:p-${index}`), "add-profile"];
        for (let index = 0; index < keys.length; index++) {
            const key = keys[index];
            assert.ok(key !== undefined);
            await tv.page.locator(`[data-focus="${key}"]`).focus();
            for (let row = Math.floor(index / 6); row < Math.ceil(keys.length / 6); row++) await tv.page.keyboard.press("ArrowDown");
            assert.ok(["change-server", "signout"].includes(await tv.focused() ?? ""));
            const origin = index >= 6 ? key : keys.length > 6 ? keys[Math.min(index % 6 + 6, keys.length - 1)] : key;
            await tv.page.keyboard.press("ArrowUp");
            assert.equal(await tv.focused(), origin);
            const visible = await tv.page.evaluate(() => {
                const avatar = document.activeElement?.querySelector('.profile-face,.profile-add-circle');
                const grid = document.querySelector('.profile-grid');
                if (avatar === null || avatar === undefined || grid === null) return false;
                const a = avatar.getBoundingClientRect(), g = grid.getBoundingClientRect();
                return a.top - 12 >= g.top && a.bottom + 12 <= g.bottom && a.left - 12 >= g.left && a.right + 12 <= g.right;
            });
            assert.equal(visible, true, "the restored avatar and focus ring remain inside the grid viewport");
        }
    });
}

tvTest("Add uses the avatar focus footprint and respects reduced motion", async tv => {
    await picker(tv);
    await tv.page.locator('[data-focus="add-profile"]').focus();
    const diameter = () => tv.page.locator('.profile-add-circle').evaluate(node => node.getBoundingClientRect().width);
    await tv.eventually(async () => Math.abs(await diameter() - 246.4) < .02, "the Add focus animation finishes at the source-sized diameter");
    await tv.page.emulateMedia({ reducedMotion: "reduce" });
    await tv.eventually(async () => await diameter() === 220, "reduced motion retains the base diameter");
    assert.equal(await tv.focused(), "add-profile");
});

tvTest("an SVG avatar URL gives way to the preset's flat PNG, as Apple's resolver does", async tv => {
    const seen: string[] = [];
    await tv.page.route("https://api.dicebear.com/**", route => { seen.push(route.request().url()); return route.fulfill({ contentType: "image/png", body: Buffer.alloc(0) }); });
    tv.fake.profiles = { ...tv.fake.profiles, items: [
        { ...profile("preset", "Preset"), avatar_url: "https://api.dicebear.com/9.x/bottts-neutral/svg?backgroundType=gradientLinear&seed=robot&size=256", avatar: "preset:dicebear:bottts-neutral:robot" },
    ] };
    await picker(tv);
    assert.equal(new URL(await tv.page.locator('[data-focus="profile:preset"] img').getAttribute("src") ?? "").pathname, "/9.x/bottts-neutral/png");
    assert.equal(new URL(await tv.page.locator('[data-focus="profile:preset"] img').getAttribute("src") ?? "").searchParams.get("backgroundType"), null);
    assert.equal(seen.some(url => url.includes("/svg")), false);
});

tvTest("picker images retain emoji and initials on error and remove fallback after transparent artwork loads", async tv => {
    await tv.page.route("**/art/transparent-profile.png", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220"/>' }));
    await tv.page.route("**/art/broken-profile.png", route => route.abort());
    tv.fake.profiles = { ...tv.fake.profiles, items: [
        { ...profile("resolved", "Resolved"), avatar_url: "/art/transparent-profile.png", avatar: "Fox" },
        { ...profile("broken", "Broken"), avatar_url: "/art/broken-profile.png", avatar: "Fox" },
        { ...profile("upload", "Upload"), avatar: "upload:opaque" },
        { ...profile("blank", "   "), avatar: "" },
    ] };
    await picker(tv);
    await tv.eventually(async () => tv.page.locator('[data-focus="profile:resolved"] .navigation-avatar-fallback').isHidden(), "the transparent avatar loaded");
    assert.equal(await tv.page.locator('[data-focus="profile:resolved"] img').isVisible(), true);
    assert.equal(await tv.page.locator('[data-focus="profile:broken"] .navigation-avatar-fallback').textContent(), "Fox");
    assert.equal(await tv.page.locator('[data-focus="profile:broken"] .navigation-avatar-fallback').isVisible(), true);
    assert.equal(await tv.page.locator('[data-focus="profile:upload"] .navigation-avatar-fallback').textContent(), "U");
    assert.equal(await tv.page.locator('[data-focus="profile:blank"] .navigation-avatar-fallback').textContent(), "?");
});

tvTest("late library choices preserve the form inputs and selected child restrictions reach creation", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    const libraries = tv.fake.hold("/user/libraries");
    let submitted: Record<string, unknown> | undefined;
    tv.fake.catalog = { route: (method, path, _profile, body) => {
        if (method === "GET" && path === "/user/libraries") return { status: 200, body: { items: [{ id: "movies", name: "Movies", type: "movies", sort_order: 0 }] } };
        if (method === "POST" && path === "/profiles") { submitted = body; return { status: 409 }; }
        return undefined;
    } };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    assert.equal(await tv.page.locator('.profile-preset').first().evaluate(node => (node as HTMLElement).offsetHeight), 104, "the layout height, without the focused picture's scale");
    await tv.page.getByRole("button", { name: "Initials", exact: true }).click();
    await tv.page.locator("#create-profile-name").fill("Kid");
    await tv.page.locator("#create-profile-pin").fill("2468");
    await tv.page.getByRole("switch", { name: "Child Profile", exact: true, checked: false }).click();
    await tv.page.getByRole("switch", { name: "Restrict libraries", exact: true, checked: true }).waitFor();
    assert.equal(await tv.focused(), "create-child");
    const name = await tv.page.locator("#create-profile-name").elementHandle();
    assert.ok(name !== null);
    await tv.page.locator("#create-profile-name").focus();
    libraries.release();
    await tv.page.getByRole("switch", { name: "Movies", exact: true, checked: false }).waitFor();
    assert.equal(await name.evaluate(element => element.isConnected), true);
    assert.equal(await tv.focused(), "create-name");
    assert.equal(await tv.page.locator("#create-profile-pin").inputValue(), "2468");
    await tv.page.getByRole("switch", { name: "Movies", exact: true, checked: false }).click();
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profile-create:alert");
    await tv.page.getByRole("alertdialog").waitFor();
    await shows(tv, "Can't Create Profile");
    await tv.page.locator('[data-focus="refusal-ok"]').click();
    await screenIs(tv, "profile-create");
    assert.deepEqual(submitted, { name: "Kid", pin: "2468", is_child: true, max_content_rating: "PG", library_restrictions_enabled: true, allowed_library_ids: ["movies"], requests_allowed: false });
    assert.equal(await tv.focused(), "create-name");
    assert.equal(await tv.page.locator("#create-profile-pin").inputValue(), "");
});

tvTest("a delayed creation reply cannot replace cancellation or issue a second write", async tv => {
    tv.fake.catalog = { route: (method, path) => method === "POST" && path === "/profiles" ? { status: 201, body: profile("late", "Late") } : undefined };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Late");
    const held = tv.fake.hold("/profiles", true);
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await tv.eventually(async () => tv.fake.paths().includes("POST /profiles"), "the held creation");
    await tv.remote(BACK);
    await screenIs(tv, "profile-create-uncertain");
    held.release();
    await tv.jump(0);
    assert.equal(await tv.screen(), "profile-create-uncertain");
    assert.equal((await handed(tv)).length, 0);
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 1);
});

tvTest("creation borrows the primary, sends one explicit request and returns to the created tile", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    const created = { ...profile("new-profile", "Guest"), is_primary: false };
    let body: Record<string, unknown> | undefined;
    let acting: string | undefined;
    tv.fake.catalog = { route: (method, path, profileId, payload) => {
        if (method !== "POST" || path !== "/profiles") return undefined;
        body = payload; acting = profileId;
        const items = tv.fake.profiles.items;
        assert.ok(Array.isArray(items));
        tv.fake.profiles = { ...tv.fake.profiles, items: [...items, created] };
        return { status: 201, body: created };
    } };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.getByRole("button", { name: "Initials", exact: true }).click();
    await tv.page.getByRole("textbox", { name: "Profile name", exact: true }).fill("  Guest  ");
    await tv.page.locator("#create-profile-pin").fill("1234");
    assert.equal(await tv.page.locator(".profile-create-preview .profile-name").textContent(), "  Guest  ");
    const held = tv.fake.hold("/profiles");
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await tv.eventually(async () => tv.fake.paths().includes("POST /profiles"), "the creation request");
    await tv.page.getByRole("button", { name: "Creating profile", exact: true }).click();
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 1);
    assert.equal((await handed(tv)).length, 0);
    held.release();
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "profile:new-profile");
    assert.equal(acting, "p-owner");
    assert.deepEqual(body, { name: "Guest", pin: "1234", is_child: false });
    assert.equal((await handed(tv)).length, 0, "management does not launch Home");
});

tvTest("supported profile creation places Requests after access controls and preserves its value", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    tv.fake.profiles.requests_allowed_supported = true;
    const created = { ...profile("new-profile", "Guest"), is_primary: false };
    let body: Record<string, unknown> | undefined;
    tv.fake.catalog = { route: (method, path, _profile, payload) => {
        if (method !== "POST" || path !== "/profiles") return undefined;
        body = payload;
        return { status: 201, body: created };
    } };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.getByRole("button", { name: "Initials", exact: true }).click();

    const order = (): Promise<string[]> => tv.page.locator(".profile-create-controls [data-focus]").evaluateAll(nodes =>
        nodes.map(node => node.getAttribute("data-focus")).filter((key): key is string => key !== null));
    let controls = await order();
    assert.ok(controls.indexOf("create-child") < controls.indexOf("edit-requests"), `Requests order was ${controls.join(", ")}`);
    assert.ok(controls.indexOf("edit-requests") < controls.indexOf("create-submit"), `Requests order was ${controls.join(", ")}`);
    const requests = tv.page.locator('[data-focus="edit-requests"]');
    assert.equal(await requests.getAttribute("aria-checked"), "true");
    await requests.click();
    assert.equal(await tv.focused(), "edit-requests", "toggling Requests keeps focus on its switch");
    assert.equal(await requests.getAttribute("aria-checked"), "false");

    await tv.page.locator('[data-focus="create-child"]').click();
    assert.equal(await tv.page.locator('[data-focus="edit-requests"]').getAttribute("aria-checked"), "false");
    controls = await order();
    assert.ok(controls.indexOf("create-child") < controls.indexOf("create-rating"), `Child access order was ${controls.join(", ")}`);
    assert.ok(controls.indexOf("create-rating") < controls.indexOf("edit-requests"), `Requests order was ${controls.join(", ")}`);
    await tv.page.locator('[data-focus="create-child"]').click();
    assert.equal(await tv.page.locator('[data-focus="edit-requests"]').getAttribute("aria-checked"), "false");

    await tv.page.locator("#create-profile-name").fill("Guest");
    await tv.page.locator('[data-focus="create-submit"]').click();
    await screenIs(tv, "profiles");
    assert.deepEqual(body, { name: "Guest", is_child: false, requests_allowed: false });
});

tvTest("supported profile creation omits an unchanged allowed Requests value", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    tv.fake.profiles.requests_allowed_supported = true;
    const created = { ...profile("new-profile", "Guest"), is_primary: false };
    let body: Record<string, unknown> | undefined;
    tv.fake.catalog = { route: (method, path, _profile, payload) => {
        if (method !== "POST" || path !== "/profiles") return undefined;
        body = payload;
        return { status: 201, body: created };
    } };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.getByRole("button", { name: "Initials", exact: true }).click();
    await tv.page.locator("#create-profile-name").fill("Guest");
    await tv.page.locator('[data-focus="create-submit"]').click();
    await screenIs(tv, "profiles");
    assert.deepEqual(body, { name: "Guest", is_child: false });
});

tvTest("supported Child creation turns untouched Requests off and sends the explicit denial", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    tv.fake.profiles.requests_allowed_supported = true;
    const created = { ...profile("new-profile", "Guest"), is_primary: false };
    let body: Record<string, unknown> | undefined;
    tv.fake.catalog = { route: (method, path, _profile, payload) => {
        if (method !== "POST" || path !== "/profiles") return undefined;
        body = payload;
        return { status: 201, body: created };
    } };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.getByRole("button", { name: "Initials", exact: true }).click();
    await tv.page.locator('[data-focus="create-child"]').click();
    assert.equal(await tv.page.locator('[data-focus="edit-requests"]').getAttribute("aria-checked"), "false");
    await tv.page.getByRole("switch", { name: "Restrict libraries", exact: true, checked: true }).click();
    await tv.page.locator("#create-profile-name").fill("Guest");
    await tv.page.locator('[data-focus="create-submit"]').click();
    await screenIs(tv, "profiles");
    assert.deepEqual(body, { name: "Guest", is_child: true, max_content_rating: "PG", library_restrictions_enabled: false, requests_allowed: false });
});

tvTest("older profile servers hide Requests and omit it from creation", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    tv.fake.profiles.requests_allowed_supported = false;
    const created = { ...profile("new-profile", "Guest"), is_primary: false };
    let body: Record<string, unknown> | undefined;
    tv.fake.catalog = { route: (method, path, _profile, payload) => {
        if (method !== "POST" || path !== "/profiles") return undefined;
        body = payload;
        return { status: 201, body: created };
    } };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.getByRole("button", { name: "Initials", exact: true }).click();
    assert.equal(await tv.page.locator('[data-focus="edit-requests"]').count(), 0);
    await tv.page.locator('[data-focus="create-child"]').click();
    assert.equal(await tv.page.locator('[data-focus="create-child"]').getAttribute("aria-checked"), "true");
    await tv.page.getByRole("switch", { name: "Restrict libraries", exact: true, checked: true }).click();
    await tv.page.locator("#create-profile-name").fill("Guest");
    await tv.page.locator('[data-focus="create-submit"]').click();
    await screenIs(tv, "profiles");
    assert.deepEqual(body, { name: "Guest", is_child: true, max_content_rating: "PG", library_restrictions_enabled: false });
});

tvTest("older profile servers hide Requests when editing", async tv => {
    tv.fake.profiles.requests_allowed_supported = false;
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    assert.equal(await tv.page.locator('[data-focus="edit-requests"]').count(), 0);
});

tvTest("creation validates locally and cancellation restores Add without launching a profile", async tv => {
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await shows(tv, "Pick a look and give it a name.");
    assert.equal(await tv.page.locator('[data-focus="create-cancel"]').count(), 0);
    assert.equal(await tv.page.locator('[data-focus="create-header-cancel"]').count(), 1);
    assert.equal(await tv.page.locator(".profile-create-preview .profile-name").textContent(), "Your Name");
    assert.equal(await tv.page.locator(".profile-create-preview-hint").isVisible(), true);
    assert.equal(await tv.page.locator(".profile-create-pin-hint").isHidden(), true);
    const submit = tv.page.locator('[data-focus="create-submit"]');
    assert.equal(await submit.getAttribute("aria-disabled"), "true");
    assert.equal(await submit.isDisabled(), true);
    await submit.click({ force: true });
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 0);

    await tv.page.getByRole("switch", { name: "Child Profile", exact: true, checked: false }).click();
    await shows(tv, "Restricts content to kid-friendly ratings");
    const ratingButton = tv.page.locator('[data-focus="create-rating"]');
    await ratingButton.click();
    await tv.page.locator('[data-screen="profile-create:picker"]').waitFor();
    assert.equal(await tv.focused(), "rating:PG");
    assert.deepEqual(await tv.page.locator(".settings-modal-options [role=radio]").allInnerTexts(), [
        "G / TV-G", "PG / TV-PG / TV-Y7", "PG-13 / TV-14", "R / TV-MA / NC-17",
    ]);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "create-rating");
    assert.equal(await tv.page.locator('[data-focus="create-rating"] .settings-row-value').innerText(), "PG / TV-PG / TV-Y7");
    await tv.page.getByRole("switch", { name: "Child Profile", exact: true, checked: true }).click();

    await tv.page.locator("#create-profile-name").fill("Guest");
    assert.equal(await tv.page.locator(".profile-create-preview-hint").isHidden(), true);
    assert.equal(await submit.getAttribute("aria-disabled"), "false");
    assert.equal(await submit.isDisabled(), false);
    await tv.page.locator("#create-profile-pin").fill("123");
    assert.equal(await tv.page.locator(".profile-create-pin-hint").isVisible(), true);
    assert.equal(await submit.getAttribute("aria-disabled"), "true");
    assert.equal(await submit.isDisabled(), true);
    await submit.click({ force: true });
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 0);

    await tv.remote(BACK);
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "add-profile");
    assert.equal((await handed(tv)).length, 0);
    await tv.page.getByRole("button", { name: "Change account", exact: true }).click();
    assert.equal(await tv.page.locator('[data-screen="server-selection"]').count(), 1);
    assert.equal(tv.fake.revokedSessions.size, 0);
});

tvTest("the Profile editor starts at the avatar choices and keeps Apple TV form geometry", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    tv.fake.profiles.requests_allowed_supported = true;
    await picker(tv);
    await tv.page.locator('[data-focus="add-profile"]').click();
    await screenIs(tv, "profile-create");

    assert.equal(await tv.focused(), "preset:0", "the form starts on the avatar choices");
    const geometry = await tv.page.evaluate(() => {
        const heading = document.querySelector<HTMLElement>(".profile-create-heading");
        const title = document.querySelector<HTMLElement>(".profile-create-title");
        const preview = document.querySelector<HTMLElement>(".profile-create-preview .profile-avatar");
        const child = document.querySelector<HTMLElement>('[data-focus="create-child"]');
        return {
            heading: heading === null ? undefined : [heading.getBoundingClientRect().x, heading.getBoundingClientRect().y],
            title: title === null ? undefined : [title.getBoundingClientRect().x, title.getBoundingClientRect().y],
            preview: preview === null ? undefined : [preview.getBoundingClientRect().x, preview.getBoundingClientRect().y],
            childSwitch: child?.querySelector(".settings-switch") !== null,
        };
    });
    const heading = geometry.heading;
    const title = geometry.title;
    const preview = geometry.preview;
    assert.ok(heading !== undefined, `heading is at ${heading?.join(", ")}`);
    assert.ok(title !== undefined && Math.abs((title[0] ?? 0) - 160) < 2 && Math.abs((title[1] ?? 0) - 120) < 2,
        `heading box is at ${title?.join(", ")} (the painted glyph begins near 163,131)`);
    assert.ok(preview !== undefined && Math.abs((preview[0] ?? 0) - 230) < 2 && Math.abs((preview[1] ?? 0) - 250) < 2,
        `preview is at ${preview?.join(", ")}`);
    assert.equal(geometry.childSwitch, true, "Child is rendered as a switch row");
    assert.equal(await tv.page.locator('[data-focus="create-submit"]').evaluate(node => node.getBoundingClientRect().width), 1160);
    assert.equal(await tv.page.locator('[data-focus="edit-requests"]').count(), 1,
        "supported servers show Requests on create");

    await tv.page.locator('[data-focus="create-child"]').click();
    assert.equal(await tv.focused(), "create-child", "toggling Child keeps focus on the switch");
    const badge = tv.page.locator(".profile-create-preview .profile-child");
    assert.equal(await badge.innerText(), "KIDS");
    // Check the painted edges. A badge inside the circular avatar can have a full box but be clipped.
    assert.equal(await badge.evaluate(node => {
        const { left, top, right, bottom, width, height } = node.getBoundingClientRect();
        const x = left + width / 2, y = top + height / 2;
        return [document.elementFromPoint(left + 1, y), document.elementFromPoint(right - 1, y),
            document.elementFromPoint(x, top + 1), document.elementFromPoint(x, bottom - 1)].every(hit => hit === node);
    }), true, "the entire KIDS badge is visible");
    await tv.page.locator('[data-focus="create-child"]').click();
    assert.equal(await tv.page.locator(".profile-create-preview .profile-child").count(), 0);
});

tvTest("the Profile editor reuses sign-in fields and Settings-style access rows", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    tv.fake.profiles.requests_allowed_supported = true;
    await picker(tv);
    await tv.page.locator('[data-focus="add-profile"]').click();
    await screenIs(tv, "profile-create");

    assert.equal(await tv.page.locator(".marquee-field").count(), 2, "Name and PIN use the shared field shell");
    assert.equal(await tv.page.locator('.marquee-field .marquee-icon').count(), 2, "Name and PIN have leading icons");
    assert.equal(await tv.page.locator('[data-focus="create-name"]').evaluate(node => node.closest(".marquee-field") !== null), true);
    assert.equal(await tv.page.locator('[data-focus="create-pin"]').evaluate(node => node.closest(".marquee-field") !== null), true);

    const child = tv.page.getByRole("switch", { name: "Child Profile", exact: true });
    assert.equal(await child.getAttribute("aria-checked"), "false");
    assert.equal(await child.locator(".settings-switch").count(), 1, "Child uses the shared Settings switch");
    await child.click();
    assert.equal(await tv.page.locator('[data-focus="create-rating"] .settings-row-value').count(), 1);
    assert.equal(await tv.page.getByRole("switch", { name: translate("newProfile.requestsAllowed"), exact: true }).count(), 1);
    assert.equal(await tv.page.locator('[data-focus="edit-requests"]').evaluate(node => node.compareDocumentPosition(document.querySelector('[data-focus="create-libraries"]')!) & 4), 4);
});

tvTest("a focused profile field grows without changing its row footprint", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    await picker(tv);
    await tv.page.locator('[data-focus="add-profile"]').click();
    await screenIs(tv, "profile-create");
    for (const key of ["create-name", "create-pin"]) {
        const input = tv.page.locator(`[data-focus="${key}"]`);
        const field = input.locator("xpath=..");
        const before = await field.evaluate(node => ({ height: node.getBoundingClientRect().height, row: node.parentElement?.getBoundingClientRect().top }));
        await input.evaluate(node => (node as HTMLInputElement).focus({ preventScroll: true }));
        const during = await field.evaluate(node => {
            if (!(node instanceof HTMLElement)) throw new Error("Expected the field shell");
            node.getAnimations().forEach(animation => animation.finish());
            const box = node.getBoundingClientRect();
            const column = node.closest(".profile-create-controls")!.getBoundingClientRect();
            return { height: node.offsetHeight, row: node.parentElement?.getBoundingClientRect().top, transform: getComputedStyle(node).transform,
                left: box.left - column.left, right: column.right - box.right, scale: box.width / node.offsetWidth };
        });
        assert.equal(before.height, 84, "the shared field keeps the source height");
        assert.equal(during.height, before.height, "focus growth uses a transform instead of changing layout height");
        assert.equal(during.row, before.row, "focus growth does not move the row below it");
        assert.notEqual(during.transform, "none", "the focused field still grows visually");
        assert.ok(during.left >= 0 && during.right >= 0, `${key} must fit the column: ${JSON.stringify(during)}`);
        assert.ok(Math.abs(during.scale - 1.012) < 0.0001, `${key} focus scale was ${during.scale}`);
    }
    await tv.page.emulateMedia({ reducedMotion: "reduce" });
    for (const field of await tv.page.locator(".marquee-field").all()) {
        await field.locator("input").focus();
        assert.equal(await field.evaluate(node => {
            node.getAnimations().forEach(animation => animation.finish());
            return getComputedStyle(node).transform;
        }), "none");
    }
});

tvTest("profile option lists open on the current choice and keep the draft on Back", async tv => {
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    tv.fake.profiles = { ...tv.fake.profiles, items: items.map((item, index) => index === 1 && typeof item === "object" && item !== null ? { ...item, max_content_rating: "PG" } : item) };
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");

    const rating = tv.page.locator('[data-focus="create-rating"]');
    const current = await rating.locator(".settings-row-value").innerText();
    await rating.click();
    await screenIs(tv, "profile-create:picker");
    assert.equal(await tv.focused(), "rating:PG", "the picker starts on the stored rating");
    assert.equal(await tv.page.locator('[role="radio"][aria-checked="true"]').count(), 1);
    await tv.remote(BACK);
    await screenIs(tv, "profile-create");
    assert.equal(await tv.focused(), "create-rating");
    assert.equal(await rating.locator(".settings-row-value").innerText(), current, "Back leaves the draft unchanged");

    await rating.click();
    await tv.page.getByRole("radio", { name: "G / TV-G", exact: true }).click();
    await screenIs(tv, "profile-create");
    assert.equal(await tv.focused(), "create-rating");
    assert.equal(await rating.locator(".settings-row-value").innerText(), "G / TV-G");
});

for (const [edit, farm] of [[false, false], [false, true], [true, false], [true, true]] as const) {
    tvTest(`the ${edit ? "edited" : "new"} ${farm ? "catalog" : "built-in"} Profile editor focuses its picture choices`, async tv => {
        if (farm) {
            tv.fake.profiles.farm_avatars_supported = true;
            tv.fake.script("/profiles/avatar-catalog?locale=en", { status: 200, body: pictures });
        } else tv.fake.profiles.farm_avatars_supported = false;
        if (edit) await manageProfiles(tv);
        else await picker(tv);
        await tv.page.locator(edit ? '[data-focus="profile:p-kid"]' : '[data-focus="add-profile"]').click();
        await screenIs(tv, "profile-create");
        if (farm) {
            await tv.page.locator('[data-focus="preset:0"]').waitFor();
        }
        assert.equal(await tv.focused(), farm ? (edit ? "category:barn" : "category:vehicles") : "preset:0",
            "the selected farm category or first DiceBear picture takes focus");
    });
}

tvTest("Profile pictures use eight circles per row and mark selection separately from focus", async tv => {
    tv.fake.script(avatarCatalog, { status: 404 });
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    const pictures = tv.page.locator(".profile-preset");
    await pictures.first().waitFor();
    assert.equal(await tv.focused(), "category:animals");
    assert.equal(await tv.page.locator(".profile-create-controls").evaluate(node => node.scrollTop), 0);
    const cells = await pictures.evaluateAll(nodes => nodes.map(node => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [x, y, width, height, getComputedStyle(node).borderRadius];
    }));
    assert.deepEqual(cells[0], [610, 404, 104, 104, "50%"]);
    assert.deepEqual(cells[7], [1646, 404, 104, 104, "50%"]);
    assert.deepEqual(cells[8], [610, 532, 104, 104, "50%"]);
    const step = async (direction: string, target: string): Promise<void> => {
        await tv.page.keyboard.press(direction);
        assert.equal(await tv.focused(), target);
    };
    await step("ArrowDown", "preset:0");
    await step("ArrowLeft", "preset:0");
    for (let index = 1; index <= 7; index++) await step("ArrowRight", `preset:${index}`);
    await step("ArrowRight", "preset:7");
    await step("ArrowDown", "preset:11");
    await step("ArrowUp", "preset:3");
    await step("ArrowLeft", "preset:2");
    await step("ArrowDown", "preset:10");
    await step("ArrowDown", "avatar-initials");
    await step("ArrowUp", "preset:8");
    await step("ArrowUp", "preset:0");
    await step("ArrowRight", "preset:1");
    const selected = tv.page.locator('.profile-preset[aria-pressed="true"]');
    assert.equal(await selected.getAttribute("data-focus"), "preset:0");
    assert.deepEqual(await selected.locator(".settings-checkmark").evaluate(node => {
        const tick = node.getBoundingClientRect(), picture = node.parentElement!.getBoundingClientRect();
        return [tick.width, tick.height, picture.right - tick.right, picture.bottom - tick.bottom, getComputedStyle(node).backgroundColor];
    }), [32, 32, 0, 0, "rgb(48, 209, 88)"]);
    assert.deepEqual(await pictures.nth(1).evaluate(node => {
        node.getAnimations().forEach(animation => animation.finish());
        const ring = getComputedStyle(node, "::before");
        return [ring.width, ring.height, ring.borderWidth, ring.borderRadius, getComputedStyle(node).transform];
    }), ["120px", "120px", "4px", "50%", "matrix(1.08, 0, 0, 1.08, 0, 0)"]);
    assert.equal(await selected.evaluate(node => getComputedStyle(node, "::before").content), "none");
    await step("ArrowUp", "category:farmers");
});

tvTest("remote moves past four rows of pictures leave the next Profile controls in view", async tv => {
    tv.fake.script(avatarCatalog, { status: 200, body: fixture("get_avatar_catalog_ok") });
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await tv.page.locator('[data-focus="preset:27"]').waitFor();
    for (const key of ["preset:0", "preset:8", "preset:16", "preset:24", "avatar-initials", "create-name", "create-pin"]) {
        await tv.remote(40);
        // Each press scrolls on the next frame.
        await tv.page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        assert.equal(await tv.focused(), key);
        if (key === "avatar-initials" || key === "create-pin") {
            const centre = await tv.page.locator(":focus").evaluate(node => {
                const rect = node.getBoundingClientRect();
                return rect.top + rect.height / 2;
            });
            assert.ok(Math.abs(centre - 870) <= 1, `${key} centre was ${centre}`);
        }
    }
});

tvTest("a late catalog never steals focus after a viewer moves away from the name", async tv => {
    const hold = tv.fake.hold("/profiles/avatar-catalog?locale=en", true);
    tv.fake.script("/profiles/avatar-catalog?locale=en", { status: 200, body: pictures });
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="create-pin"]').focus();
    await tv.page.locator('[data-focus="create-name"]').focus();
    hold.release();
    await tv.page.locator('[data-focus="preset:0"]').waitFor();
    assert.equal(await tv.focused(), "create-name", "returning to a non-empty name keeps focus there when pictures arrive");
});

tvTest("an Initials edit with no saved picture has a real avatar focus target", async tv => {
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    const owner = items[0];
    assert.ok(owner !== undefined);
    tv.fake.profiles = { items: [{ ...owner, id: "p-owner", is_primary: true }, { ...owner, id: "p-kid", name: "Kid", avatar: "", avatar_url: undefined, is_primary: false, is_child: true }], farm_avatars_supported: false };
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="style:initials"]').click();
    assert.equal(await tv.focused(), "style:initials", "Initials remains the focus target when no preset exists");
    assert.equal(await tv.page.locator('[data-focus="preset:0"]').count(), 0);
});

tvTest("the Profile editor places Requests before library limits and skips unchanged Save", async tv => {
    const held = tv.fake.hold("/user/libraries");
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    tv.fake.profiles = { ...tv.fake.profiles, items: items.map(item => item.id === "p-kid"
        ? { ...item, library_restrictions_enabled: true, allowed_library_ids: ["movies"] }
        : item) };
    tv.fake.catalog = { route: (method, path) => method === "GET" && path === "/user/libraries"
        ? { status: 200, body: { items: [{ id: "movies", name: "Movies", type: "movies", sort_order: 0 }, { id: "shows", name: "Shows", type: "shows", sort_order: 1 }] } }
        : undefined };
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");

    const save = tv.page.locator('[data-focus="create-submit"]');
    assert.equal(await save.getAttribute("data-navigation-disabled"), "true", "unchanged Save is skipped by remote navigation");
    assert.equal(await save.evaluate(node => getComputedStyle(node).opacity), "0.45", "unchanged Save is dimmed");
    const requestsControl = tv.page.locator('[data-focus="edit-requests"]');
    await requestsControl.waitFor();
    await tv.page.locator('[data-focus="edit-quality"]').click();
    await screenIs(tv, "profile-create:picker");
    assert.equal(await tv.focused(), "quality:1080p");
    held.release();
    await tv.page.locator('[data-focus="library:movies"]').waitFor();
    assert.equal(await tv.focused(), "quality:1080p", "late libraries leave the option list focused");
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "edit-quality");
    await requestsControl.focus();
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.focused(), "edit-requests", "Requests stays in its own navigation row");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "edit-requests", "Requests does not enter the library row");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "create-libraries", "Requests moves to Restrict libraries before the library switches");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "library:movies");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "library:shows");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "delete-profile", "remote navigation skips unchanged Save");

    const order = await tv.page.locator(".profile-create-controls [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
    const requests = order.indexOf("edit-requests");
    const libraries = order.indexOf("create-libraries");
    assert.ok(requests >= 0 && libraries >= 0 && requests < libraries, `Requests order was ${order.join(", ")}`);
});

tvTest("the Profile editor skips invalid Create until the name is valid", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    tv.fake.profiles.requests_allowed_supported = true;
    await picker(tv);
    await tv.page.locator('[data-focus="add-profile"]').click();
    await screenIs(tv, "profile-create");

    await tv.page.locator('[data-focus="create-child"]').focus();
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "edit-requests", "Requests remains reachable while invalid Create is skipped");
    await tv.page.keyboard.press("ArrowDown");
    assert.notEqual(await tv.focused(), "create-submit", "invalid Create is skipped by remote navigation");

    await tv.page.locator("#create-profile-name").fill("Viewer");
    await tv.page.locator('[data-focus="create-child"]').focus();
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "create-submit", "valid Create is reachable by remote navigation");
});

tvTest("an unchanged non-primary Save closes without sending a patch", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="create-submit"]').click();
    await screenIs(tv, "profiles");
    assert.deepEqual(profileWrites(tv), []);
});

tvTest("Profile deletion uses the Apple TV confirmation treatment and keeps Cancel focused", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="delete-profile"]').click();
    const dialog = tv.page.getByRole("alertdialog", { name: "Delete Kid?" });
    await dialog.waitFor();
    assert.equal(await tv.focused(), "cancel-delete");
    const treatment = await dialog.evaluate(node => {
        const panel = node as HTMLElement;
        const title = panel.querySelector<HTMLElement>(".skyline-confirm-title");
        const message = panel.querySelector<HTMLElement>(".skyline-confirm-message");
        const destructive = panel.querySelector<HTMLElement>(".skyline-destructive");
        return {
            className: panel.className,
            titleAlign: title === null ? "" : getComputedStyle(title).textAlign,
            messageAlign: message === null ? "" : getComputedStyle(message).textAlign,
            messageWidth: message?.getBoundingClientRect().width ?? 0,
            destructiveBackground: destructive === null ? "" : getComputedStyle(destructive).backgroundColor,
        };
    });
    assert.match(treatment.className, /profile-delete-confirmation/);
    assert.equal(treatment.titleAlign, "left");
    assert.equal(treatment.messageAlign, "left");
    assert.ok(treatment.messageWidth > 0 && treatment.messageWidth < 700, `message width ${treatment.messageWidth}`);
    assert.notEqual(treatment.destructiveBackground, "rgba(255, 255, 255, 0.07)");
    await tv.page.locator('[data-focus="cancel-delete"]').click();
    assert.equal(await tv.focused(), "delete-profile", "Cancel returns to Delete");
});

tvTest("Who's Watching restores a remembered profile and maps the third tile down to Change account", async tv => {
    tv.fake.profiles = { ...tv.fake.profiles, items: [profile("p-0", "First"), profile("p-1", "Second"), profile("p-2", "Third")] };
    await picker(tv);
    await tv.page.evaluate(() => {
        const harness = window.harness;
        const server = harness.server;
        const root = document.getElementById("root");
        if (server === undefined || root === null) throw new Error("profile flow required");
        harness.profileController?.destroy();
        const launch = Object.create(server.profileLaunch) as typeof server.profileLaunch;
        Object.defineProperty(launch, "rememberedProfileId", { configurable: true, get: () => "p-1" });
        launch.requiresSelection = () => true;
        harness.mountProfiles(root, { server, launch, onSelected: () => undefined, onSignedOut: () => undefined, onChangeServer: () => undefined });
    });
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "profile:p-1");
    await tv.page.locator('[data-focus="profile:p-2"]').focus();
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "change-server");
});

tvTest("bootstrap creation omits primary and restricted access context", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    tv.fake.profiles = { ...tv.fake.profiles, items: [] };
    let body: Record<string, unknown> | undefined;
    let acting: string | undefined;
    const created = { ...profile("first", "First"), is_primary: true };
    tv.fake.catalog = { route: (method, path, profileId, payload) => {
        if (method !== "POST" || path !== "/profiles") return undefined;
        body = payload; acting = profileId;
        tv.fake.profiles = { ...tv.fake.profiles, items: [created] };
        return { status: 201, body: created };
    } };
    await picker(tv);
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profile-create");
    assert.equal(await tv.page.locator('[data-focus="create-child"]').count(), 0);
    await tv.page.getByRole("button", { name: "Initials", exact: true }).click();
    await tv.page.locator("#create-profile-name").fill("First");
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "profile:first");
    assert.equal(acting, undefined);
    assert.deepEqual(body, { name: "First" });
});

tvTest("creation cannot repaint or retain borrowed authority when selection synchronously destroys the picker", async tv => {
    await picker(tv);
    await tv.page.evaluate(() => {
        const harness = window.harness;
        const server = harness.server;
        const root = document.getElementById("root");
        if (server === undefined || root === null) throw new Error("profile flow required");
        const stop = server.session.onAuthorityChange(change => {
            if (change.reason !== "profile_selected") return;
            stop();
            harness.profileController?.destroy();
            const successor = document.createElement("section"); successor.dataset.screen = "successor";
            const control = document.createElement("button"); control.textContent = "Successor"; control.dataset.focus = "successor";
            successor.appendChild(control); root.replaceChildren(successor); control.focus();
        });
    });
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    const result = await tv.page.evaluate(() => ({ screen: document.querySelector('[data-screen]')?.getAttribute('data-screen'),
        focus: document.activeElement?.getAttribute('data-focus'), acting: window.harness.server?.session.activeProfile?.id }));
    assert.deepEqual(result, { screen: "successor", focus: "successor", acting: undefined });
    assert.equal((await handed(tv)).length, 0);
});

tvTest("a structured creation rejection keeps the editable draft instead of treating the write as uncertain", async tv => {
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Guest");
    await tv.page.locator("#create-profile-pin").fill("1234");
    tv.fake.script("/profiles", { status: 409, headers: { "Content-Type": "application/problem+json" }, body: {
        ...fixture("rate_limited"), status: 409, type: "https://silo.example.test/problems/profile_name_conflict",
    } });
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profile-create:alert");
    await tv.page.getByRole("alertdialog").waitFor();
    await shows(tv, "Can't Create Profile");
    assert.equal(await tv.focused(), "refusal-ok");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profile-create");
    assert.equal(await tv.focused(), "create-name");
    assert.equal(await tv.page.locator("#create-profile-name").inputValue(), "Guest");
    assert.equal(await tv.page.locator("#create-profile-pin").inputValue(), "");
    assert.equal(await tv.page.getByRole("button", { name: "Create Profile", exact: true }).isVisible(), true);
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 1);
});

tvTest("an uncertain creation requires list reconciliation instead of replaying the write", async tv => {
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Guest");
    tv.fake.script("/profiles", { status: 503 });
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profile-create-error");
    assert.equal(await tv.page.getByRole("button", { name: "Create Profile", exact: true }).count(), 0);
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profile-create-uncertain");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles");
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 1);
    assert.equal((await handed(tv)).length, 0);
});

tvTest("a PIN-protected primary verifies for creation and cancellation never launches Home", async tv => {
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    const child = items.find((item: Record<string, unknown>) => item.id === "p-kid") as Record<string, unknown>;
    tv.fake.profiles = { ...tv.fake.profiles, items: [{ ...child, is_primary: true }] };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "pin");
    await enterPin(tv, "1111");
    await shows(tv, "Wrong PIN. Try again.");
    await enterPin(tv, KID_PIN);
    await screenIs(tv, "profile-create");
    await tv.remote(BACK);
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "add-profile");
    assert.equal((await handed(tv)).length, 0);
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 0);
});

tvTest("an empty household offers creation and a failed list offers Try again", async (tv) => {
    tv.fake.script("/profiles", { status: 200, body: { ...tv.fake.profiles, items: [] } });
    await signIn(tv);
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "add-profile");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profile-create");
    tv.fake.script("/profiles", { status: 500 });
    await tv.remote(BACK);
    await screenIs(tv, "profiles-error");
    await shows(tv, "Something went wrong");
    await shows(tv, "The server ran into a problem. Try again in a moment.");
    assert.equal(await tv.focused(), "retry");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles");
});

tvTest("a new Child profile defaults to restricted libraries and sends the selected library", async tv => {
    let body: Record<string, unknown> | undefined;
    tv.fake.catalog = { route: (method, path, _profile, payload) => {
        if (method === "GET" && path === "/user/libraries") return { status: 200, body: { items: [{ id: "movies", name: "Movies", type: "movies", sort_order: 0 }] } };
        if (method === "POST" && path === "/profiles") { body = payload; return { status: 201, body: profile("new-child", "Kid") }; }
        return undefined;
    } };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Kid");
    await tv.page.locator('[data-focus="create-child"]').click();
    assert.equal(await tv.page.getByRole("switch", { name: "Restrict libraries", exact: true, checked: true }).isVisible(), true);
    await tv.page.locator('[data-focus="library:movies"]').waitFor();
    assert.equal(await tv.page.getByRole("switch", { name: "Movies", exact: true, checked: false }).isVisible(), true);
    await tv.page.getByRole("switch", { name: "Movies", exact: true, checked: false }).click();
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profiles");
    assert.deepEqual(body, { name: "Kid", is_child: true, max_content_rating: "PG", library_restrictions_enabled: true, allowed_library_ids: ["movies"], requests_allowed: false });
});

tvTest("submitting a restricted child profile without selected libraries shows a refusal dialog without POST and returns focus to Restrict libraries", async tv => {
    tv.fake.catalog = { route: (method, path) => method === "GET" && path === "/user/libraries" ? { status: 200, body: { items: [{ id: "movies", name: "Movies", type: "movies", sort_order: 0 }] } } : undefined };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Kid");
    await tv.page.locator('[data-focus="create-child"]').click();
    await tv.page.locator('[data-focus="library:movies"]').waitFor();
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profile-create:alert");
    await tv.page.getByRole("alertdialog").waitFor();
    await shows(tv, "Choose a Library");
    await shows(tv, "Select at least one library for this child profile.");
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 0);
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profile-create");
    assert.equal(await tv.focused(), "create-libraries");
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 0);
});

tvTest("a Child profile may turn library restriction off and creates without library IDs", async tv => {
    let body: Record<string, unknown> | undefined;
    tv.fake.catalog = { route: (method, path, _profile, payload) => {
        if (method === "GET" && path === "/user/libraries") return { status: 200, body: { items: [{ id: "movies", name: "Movies", type: "movies", sort_order: 0 }] } };
        if (method === "POST" && path === "/profiles") { body = payload; return { status: 201, body: profile("new-child", "Kid") }; }
        return undefined;
    } };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Kid");
    await tv.page.locator('[data-focus="create-child"]').click();
    await tv.page.getByRole("switch", { name: "Restrict libraries", exact: true, checked: true }).click();
    await tv.page.getByRole("switch", { name: "Restrict libraries", exact: true, checked: false }).waitFor();
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profiles");
    assert.deepEqual(body, { name: "Kid", is_child: true, max_content_rating: "PG", library_restrictions_enabled: false, requests_allowed: false });
});

tvTest("a Child profile stays restricted while libraries are loading", async tv => {
    const held = tv.fake.hold("/user/libraries");
    tv.fake.catalog = { route: () => undefined };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Kid");
    await tv.page.locator('[data-focus="create-child"]').click();
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profile-create:alert");
    await shows(tv, "Choose a Library");
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 0);
    held.release();
});

tvTest("a failed library load keeps Child creation restricted and offers Retry", async tv => {
    let failed = true;
    tv.fake.catalog = { route: (method, path) => {
        if (method !== "GET" || path !== "/user/libraries") return undefined;
        if (failed) { failed = false; return { status: 500 }; }
        return { status: 200, body: { items: [{ id: "movies", name: "Movies", type: "movies", sort_order: 0 }] } };
    } };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Kid");
    await tv.page.locator('[data-focus="create-child"]').click();
    await tv.page.locator('[data-focus="libraries-retry"]').waitFor();
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profile-create:alert");
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 0);
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-focus="libraries-retry"]').click();
    await tv.page.locator('[data-focus="library:movies"]').waitFor();
});

tvTest("an empty library list keeps Child creation restricted without POST", async tv => {
    tv.fake.catalog = { route: (method, path) => method === "GET" && path === "/user/libraries" ? { status: 200, body: { items: [] } } : undefined };
    await picker(tv);
    await tv.page.getByRole("button", { name: "Add", exact: true }).click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Kid");
    await tv.page.locator('[data-focus="create-child"]').click();
    await shows(tv, "No libraries are available to assign.");
    await tv.page.getByRole("button", { name: "Create Profile", exact: true }).click();
    await screenIs(tv, "profile-create:alert");
    assert.equal(tv.fake.paths().filter(path => path === "POST /profiles").length, 0);
});

tvTest("remembered-profile offline restore keeps the Auger startup splash mounted until restoreOffline resolves (#992)", async tv => {
    await picker(tv);
    const owner: ProfileSummary = { id: "p-owner", name: "Owner", hasPin: false, isPrimary: true, isChild: false, avatarUrl: undefined };
    const mountHeldOfflineLaunch = async (): Promise<number> => {
        return await tv.page.evaluate(() => {
            const harness = window.harness;
            const server = harness.server;
            const root = document.getElementById("root");
            if (server === undefined || root === null) throw new Error("profile flow required");
            harness.profileController?.destroy();
            const baseline = harness.catalogListeners();
            let resolveRestore: ((value: ProfileSummary | undefined) => void) | undefined;
            const held = new Promise<ProfileSummary | undefined>(resolve => { resolveRestore = resolve; });
            const launch = Object.create(server.profileLaunch) as typeof server.profileLaunch;
            Object.defineProperty(launch, "remembered", { get: () => true });
            launch.requiresSelection = () => false;
            launch.restoreOffline = () => held;
            const selected: string[] = [];
            const controller = harness.mountProfiles(root, {
                server: { ...server, localRestore: true },
                launch,
                onSelected: active => { selected.push(active.profile.id); },
                onSignedOut: () => undefined,
                onChangeServer: () => undefined,
            });
            Reflect.set(globalThis, "__heldLaunch", { controller, selected, resolve: resolveRestore });
            return baseline;
        });
    };

    const baselineListeners = await mountHeldOfflineLaunch();
    const splash = tv.page.locator(".auger-startup-splash");
    await splash.waitFor({ state: "visible" });
    await tv.jump(500);
    assert.equal(await splash.count(), 1, "splash stays mounted while restoreOffline is pending");
    const state = await splash.evaluate(node => {
        const img = node.querySelector("img.auger-loading-wordmark");
        return {
            color: getComputedStyle(node).color,
            focused: document.activeElement === node,
            src: img?.getAttribute("src") ?? null,
            loaded: img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0,
            hasSpinner: node.querySelector(".marquee-spinner") !== null,
            lang: node.getAttribute("lang"),
            dir: node.getAttribute("dir"),
            listeners: window.harness.catalogListeners(),
        };
    });
    assert.equal(state.color, "rgb(237, 237, 237)");
    assert.equal(state.focused, true);
    assert.equal(state.src, "img/auger-wordmark.png");
    assert.equal(state.loaded, true);
    assert.equal(state.hasSpinner, true);
    assert.equal(state.lang, "en");
    assert.equal(state.dir, "ltr");
    assert.equal(state.listeners, baselineListeners + 2);

    await tv.page.evaluate(() => {
        window.harness.showLanguage("de");
        window.harness.landLanguage("de", { "common.loading": "Wird geladen" });
    });
    assert.equal(await splash.getAttribute("aria-label"), "Wird geladen");
    assert.equal(await splash.getAttribute("lang"), "de");
    assert.equal(await splash.getAttribute("dir"), "ltr");
    await tv.page.evaluate(() => { window.harness.showLanguage(null); });

    await tv.page.evaluate(profile => {
        const held = Reflect.get(globalThis, "__heldLaunch") as {
            controller: { destroy(): void };
            selected: string[];
            resolve?: (value: ProfileSummary | undefined) => void;
        };
        held.resolve?.(profile);
    }, owner);

    await tv.eventually(async () => await splash.count() === 0, "splash removed once restoreOffline resolves");
    const afterResolve = await tv.page.evaluate(() => ({
        listeners: window.harness.catalogListeners(),
        selected: (Reflect.get(globalThis, "__heldLaunch") as { selected: string[] }).selected,
    }));
    assert.deepEqual(afterResolve.selected, [owner.id]);
    assert.equal(afterResolve.listeners, baselineListeners + 1, "clearLaunchSplash releases the launch splash catalog listener on resolve");

    const afterDestroy = await tv.page.evaluate(() => {
        const held = Reflect.get(globalThis, "__heldLaunch") as { controller: { destroy(): void } };
        held.controller.destroy();
        Reflect.deleteProperty(globalThis, "__heldLaunch");
        return window.harness.catalogListeners();
    });
    assert.equal(afterDestroy, baselineListeners);

    const secondBaseline = await mountHeldOfflineLaunch();
    await splash.waitFor({ state: "visible" });
    assert.equal(await tv.page.evaluate(() => window.harness.catalogListeners()), secondBaseline + 2);
    const destroyedWhilePending = await tv.page.evaluate(() => {
        const held = Reflect.get(globalThis, "__heldLaunch") as { controller: { destroy(): void } };
        held.controller.destroy();
        Reflect.deleteProperty(globalThis, "__heldLaunch");
        return window.harness.catalogListeners();
    });
    assert.equal(await splash.count(), 0);
    assert.equal(destroyedWhilePending, secondBaseline, "controller.destroy releases the launch splash catalog listener while restoreOffline is pending");
});

async function manageProfiles(tv: Tv): Promise<void> {
    await picker(tv);
    assert.equal(await tv.page.locator(".profile-picker-title").textContent(), "Who's watching?");
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowLeft");
    assert.equal(await tv.focused(), "manage-profiles");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.page.locator(".profile-picker-title").textContent(), "Manage Profiles");
    assert.equal(await tv.page.locator('[data-focus="manage-profiles"]').innerText(), "Done");
}

function profileWrites(tv: Tv) {
    return tv.fake.requests.filter(request => request.path.startsWith("/profiles/") && ["PATCH", "DELETE"].includes(request.method));
}

tvTest("Manage Profiles asks for the Primary PIN, reloads the target and only renames it", async tv => {
    const owner = { ...profile("p-owner", "Laura"), is_primary: true, has_pin: true };
    const kid = { ...profile("p-kid", "Kid"), has_pin: true, is_child: true, avatar: "upload:saved",
        avatar_url: "/profile-avatars/saved.png", library_restrictions_enabled: true, allowed_library_ids: ["private"], max_content_rating: "12" };
    tv.fake.profiles = { items: [owner, kid] };
    tv.fake.changePin("p-owner", "1357");
    await manageProfiles(tv);
    await tv.page.keyboard.press("ArrowUp");
    await tv.page.keyboard.press("ArrowRight");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "pin");
    assert.equal(await tv.page.locator(".pin-name").innerText(), "Laura");
    await enterPin(tv, "0000");
    await shows(tv, "Wrong PIN. Try again.");
    assert.deepEqual(profileWrites(tv), []);
    tv.fake.profiles = { items: [owner, { ...kid, name: "Fresh" }] };
    assert.equal(await tv.page.evaluate(() => window.harness.numberKeys), 1);
    for (const code of [49, 51, 53, 55]) await tv.remote(code);
    await screenIs(tv, "profile-create");
    assert.equal(await tv.page.evaluate(() => window.harness.numberKeys), 0, "the form keeps its own text entry");
    assert.equal(await tv.page.locator(".profile-create-title").innerText(), "Edit Profile");
    assert.equal(await tv.page.locator("#create-profile-name").inputValue(), "Fresh");
    assert.equal(await tv.page.locator("#create-profile-pin").inputValue(), "");
    assert.match(await tv.page.locator(".profile-create-preview img").getAttribute("src") ?? "", /saved.png/);
    await tv.page.locator("#create-profile-name").fill("  Sam  ");
    tv.fake.catalog = { route: (method, path) => {
        if (method !== "PATCH" || path !== "/profiles/p-kid") return undefined;
        const saved = { ...kid, name: "Sam" };
        tv.fake.profiles = { items: [owner, saved] };
        return { status: 200, body: saved };
    } };
    await tv.page.getByRole("button", { name: "Save", exact: true }).click();
    await screenIs(tv, "profiles");
    const writes = profileWrites(tv);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0]?.body, { name: "Sam" });
    assert.equal(writes[0]?.headers["x-profile-id"], "p-owner");
    assert.match(writes[0]?.headers["x-profile-token"] ?? "", /^pvt-/);
    assert.equal(await tv.focused(), "profile:p-kid");
    assert.equal(await tv.page.locator('[data-focus="profile:p-kid"] .profile-name').innerText(), "Sam");
    assert.equal(await tv.page.evaluate(() => window.harness.server?.session.activeProfile), undefined);
    assert.deepEqual(await handed(tv), []);
});

tvTest("Manage Profiles keeps the primary, sends nothing on unchanged Save or Back, and resets on a new visit", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await screenIs(tv, "profile-create");
    assert.equal(await tv.page.locator('[data-focus="delete-profile"], [data-focus="create-libraries"]').count(), 0);
    await tv.page.getByRole("button", { name: "Save", exact: true }).click();
    await screenIs(tv, "profiles");
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator("#create-profile-name").fill("Cancelled");
    await tv.remote(BACK);
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "profile:p-kid");
    assert.deepEqual(profileWrites(tv), []);
    await tv.remote(BACK);
    assert.equal(await tv.page.locator(".profile-picker-title").innerText(), "Who's watching?");
    await tv.page.locator('[data-focus="manage-profiles"]').click();
    await tv.page.evaluate(() => window.harness.switchProfile());
    await screenIs(tv, "profiles");
    assert.equal(await tv.page.locator(".profile-picker-title").innerText(), "Who's watching?");
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await handedCount(tv, 1);
});

tvTest("Manage Profiles saves a chosen picture, PIN and supported limits without resetting other access", async tv => {
    tv.fake.profiles.farm_avatars_supported = false;
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="preset:1"]').click();
    await tv.page.locator("#create-profile-pin").fill("1234");
    await tv.page.locator('[data-focus="create-rating"]').click();
    await tv.page.getByRole("radio", { name: "G / TV-G", exact: true }).click();
    await tv.page.locator('[data-focus="edit-age"]').click();
    await tv.page.getByRole("radio", { name: "1", exact: true }).click();
    await tv.page.locator('[data-focus="edit-require-age"]').click();
    await tv.page.locator('[data-focus="edit-requests"]').click();
    tv.fake.script("/profiles/p-kid", { status: 200, body: { ...profile("p-kid", "Kid"), has_pin: true, is_child: true } });
    await tv.page.getByRole("button", { name: "Save", exact: true }).click();
    await screenIs(tv, "profiles");
    assert.deepEqual(profileWrites(tv).map(request => request.body), [{
        avatar: "preset:dicebear:fun-emoji:pocket-panther", pin: "1234", max_content_rating: "G",
        max_advisory_age: 1, require_advisory_age: true, requests_allowed: false,
    }]);
    assert.deepEqual(catalogReads(tv), []);
});

tvTest("Manage Profiles changing only playback quality sends only that limit", async tv => {
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    tv.fake.profiles = { ...tv.fake.profiles, items: items.map((item, index) => index === 1 && typeof item === "object" && item !== null
        ? { ...item, max_playback_quality: "2160p" } : item) };
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="edit-quality"]').click();
    await tv.page.getByRole("radio", { name: "1080p", exact: true }).click();
    tv.fake.script("/profiles/p-kid", { status: 200, body: { ...profile("p-kid", "Kid"), max_playback_quality: "1080p" } });
    await tv.page.getByRole("button", { name: "Save", exact: true }).click();
    await screenIs(tv, "profiles");
    assert.deepEqual(profileWrites(tv).map(request => request.body), [{ max_playback_quality: "1080p" }]);
});

tvTest("Manage Profiles clears rating and advisory age limits through Any and No limit", async tv => {
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    tv.fake.profiles = { ...tv.fake.profiles, items: items.map((item, index) => index === 1 && typeof item === "object" && item !== null
        ? { ...item, is_child: true, max_content_rating: "PG", max_advisory_age: 3, require_advisory_age: false } : item) };
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="create-rating"]').click();
    assert.deepEqual(await tv.page.getByRole("radio").allInnerTexts(), [
        "Any", "G / TV-G", "6 / FSK 6", "PG / TV-PG / TV-Y7", "12 / 12A / FSK 12", "PG-13 / TV-14", "15 / MA 15+", "16", "R / TV-MA / NC-17",
    ]);
    await tv.page.getByRole("radio", { name: "12 / 12A / FSK 12", exact: true }).click();
    assert.equal(await tv.page.locator('[data-focus="create-rating"] .settings-row-value').innerText(), "12 / 12A / FSK 12");
    await tv.page.locator('[data-focus="create-rating"]').click();
    assert.equal(await tv.focused(), "rating:12");
    await tv.page.getByRole("radio", { name: "Any", exact: true }).click();
    assert.equal(await tv.page.locator('[data-focus="create-rating"] .settings-row-value').innerText(), "Any");
    await tv.page.locator('[data-focus="edit-age"]').click();
    await tv.page.getByRole("radio", { name: "No limit", exact: true }).click();
    tv.fake.script("/profiles/p-kid", { status: 200, body: { ...profile("p-kid", "Kid"), has_pin: true, is_child: true } });
    await tv.page.getByRole("button", { name: "Save", exact: true }).click();
    await screenIs(tv, "profiles");
    assert.deepEqual(profileWrites(tv).map(request => request.body), [{
        max_content_rating: null, max_advisory_age: null, require_advisory_age: false,
    }]);
});

tvTest("Manage Profiles keeps the edits after a refused Save, and Save sends them again", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    const listReads = () => tv.fake.requests.filter(request => request.method === "GET" && request.path === "/profiles").length;
    const before = listReads();
    await tv.page.locator("#create-profile-name").fill("Robin");
    tv.fake.script("/profiles/p-kid", problem(422, "invalid", "private server detail"));
    await tv.page.getByRole("button", { name: "Save", exact: true }).click();
    const alert = tv.page.getByRole("alertdialog");
    await alert.waitFor();
    assert.doesNotMatch(await alert.innerText(), /private server detail/);
    await tv.page.keyboard.press("Enter");
    await alert.waitFor({ state: "detached" });
    assert.equal(await tv.page.locator("#create-profile-name").inputValue(), "Robin");
    assert.equal(listReads(), before, "a refusal changes nothing, so the household is not read again");
    tv.fake.script("/profiles/p-kid", { status: 200, body: { ...profile("p-kid", "Robin"), has_pin: true, is_child: true } });
    await tv.page.getByRole("button", { name: "Save", exact: true }).click();
    await screenIs(tv, "profiles");
    assert.deepEqual(profileWrites(tv).map(request => request.body), [{ name: "Robin" }, { name: "Robin" }]);
});

tvTest("Manage Profiles cancels deletion without a write and confirms once before refreshing the picker", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    const remove = tv.page.locator('[data-focus="delete-profile"]');
    await remove.focus();
    const scroll = () => tv.page.locator(".profile-create-controls").evaluate(node => node.scrollTop);
    const before = await scroll();
    assert.ok(before > 0);
    await remove.click();
    await tv.page.getByRole("alertdialog", { name: "Delete Kid?" }).waitFor();
    assert.equal(await scroll(), before);
    assert.deepEqual(await tv.page.getByRole("alertdialog").getByRole("button").evaluateAll(buttons =>
        buttons.map(button => parseFloat(getComputedStyle(button).borderRadius) >= button.getBoundingClientRect().height / 2)), [true, true]);
    assert.equal(await tv.focused(), "cancel-delete");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "delete-profile");
    await tv.page.keyboard.press("Enter");
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "delete-profile");
    assert.equal(await scroll(), before);
    assert.deepEqual(profileWrites(tv), []);
    tv.fake.catalog = { route: (method, path) => {
        if (method !== "DELETE" || path !== "/profiles/p-kid") return undefined;
        tv.fake.profiles = fixture("list_profiles_ok");
        return { status: 204 };
    } };
    await tv.page.keyboard.press("Enter");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "confirm-delete");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profiles");
    assert.deepEqual(profileWrites(tv).map(request => [request.method, request.path, request.headers["x-profile-id"]]), [["DELETE", "/profiles/p-kid", "p-owner"]]);
    assert.deepEqual(tv.fake.paths().slice(-2), ["DELETE /profiles/p-kid", "GET /profiles"]);
    assert.equal(await tv.page.locator('[data-focus="profile:p-kid"]').count(), 0);
    assert.equal(await tv.focused(), "profile:p-owner");
    assert.deepEqual(await handed(tv), []);
});

for (const method of ["PATCH", "DELETE"]) {
    tvTest(`Manage Profiles blocks selection after a lost ${method} until the household reloads`, async tv => {
        await manageProfiles(tv);
        await tv.page.locator('[data-focus="profile:p-kid"]').click();
        await screenIs(tv, "profile-create");
        tv.fake.dropNextAnswer("/profiles/p-kid");
        const held = tv.fake.hold("/profiles");
        if (method === "PATCH") {
            await tv.page.locator('[data-focus="edit-remove-pin"]').click();
            await tv.page.getByRole("button", { name: "Save", exact: true }).click();
        } else {
            await tv.page.locator('[data-focus="delete-profile"]').click();
            await tv.page.locator('[data-focus="confirm-delete"]').click();
        }
        await tv.page.getByRole("alertdialog").getByText(/couldn.t confirm/i).waitFor();
        await tv.page.keyboard.press("Enter");
        await screenIs(tv, "profiles-loading");
        await tv.remote(BACK);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.locator(".profile-tile").count(), 0);
        assert.deepEqual(await handed(tv), []);
        held.release();
        await screenIs(tv, "profiles");
        assert.deepEqual(profileWrites(tv).map(request => request.method), [method]);
        if (method === "PATCH") assert.deepEqual(profileWrites(tv)[0]?.body, { pin: null });
        assert.deepEqual(tv.fake.paths().slice(-2), [`${method} /profiles/p-kid`, "GET /profiles"]);
    });
}

const avatarCatalog = "/profiles/avatar-catalog?locale=en";
const tractor = "/api/v2/profile-avatars/farm-red-tractor.5d41402abc4b2a76b9719d911017c592.png?exp=1767225600&sig=abc";
const pictures = { categories: [
    { id: "vehicles", label: "Vehicles", presets: [
        { id: "farm-loader", label: "Loader", url: "/profile-avatars/farm-loader.png" },
        { id: "farm-red-tractor", label: "Little red tractor", url: "/profile-avatars/farm-red-tractor.png", image_url: tractor },
    ] },
    { id: "barn", label: "Barnyard", presets: [{ id: "farm-cow", label: "Cow", url: "/profile-avatars/farm-cow.png" }] },
] };
const catalogReads = (tv: Tv) => tv.fake.requests.filter(request => request.path.startsWith("/profiles/avatar-catalog"));

for (const edit of [true, false]) {
    tvTest(`Profile pictures: ${edit ? "edit" : "create"} saves the chosen catalog picture and reads it back`, async tv => {
        const id = edit ? "p-kid" : "new-profile";
        const target = edit ? "/profiles/p-kid" : "/profiles";
        const method = edit ? "PATCH" : "POST";
        const expected = "https://silo.example.test" + tractor;
        await tv.page.route(expected, route => route.fulfill({ path: "app/img/auger-mark.png" }));
        const showsTractor = async (container: Locator): Promise<void> => {
            const image = container.locator("img");
            assert.equal(await image.getAttribute("src"), expected);
            await tv.eventually(() => image.evaluate(node => node instanceof HTMLImageElement && !node.hidden && node.naturalWidth > 0),
                "the signed picture loaded");
        };
        tv.fake.script(avatarCatalog, { status: 200, body: pictures }, { status: 200, body: pictures });
        tv.fake.catalog = { route: (verb, path, _profile, body) => {
            if (verb !== method || path !== target) return undefined;
            // Reference() chooses one stable replacement per id for every retired DiceBear seed.
            const avatar = String(body?.avatar).startsWith("preset:dicebear:")
                ? (edit ? "preset:farm-sheep" : "preset:farm-horse") : body?.avatar;
            const saved = { ...profile(id, "Sam"), avatar, avatar_url: avatar === "preset:farm-red-tractor" ? tractor : undefined };
            const items = tv.fake.profiles.items;
            assert.ok(Array.isArray(items));
            tv.fake.profiles.items = [...items.filter(item => item.id !== id), saved];
            return { status: edit ? 200 : 201, body: saved };
        } };
        if (edit) {
            tv.fake.profiles.farm_avatars_supported = false;
            await manageProfiles(tv);
            tv.fake.profiles.farm_avatars_supported = true;
        } else await picker(tv);
        assert.equal(catalogReads(tv).length, 0);
        await tv.page.locator(edit ? '[data-focus="profile:p-kid"]' : '[data-focus="add-profile"]').click();
        await screenIs(tv, "profile-create");
        await tv.page.locator(".profile-preset").first().waitFor();
        assert.deepEqual(catalogReads(tv).map(r => [r.method, r.path, r.headers["x-profile-id"], r.headers["x-profile-token"]]),
            [["GET", avatarCatalog, undefined, undefined]]);
        assert.equal(await tv.page.locator('[data-focus="shuffle-avatars"], [data-focus^="style:"]').count(), 0);
        assert.deepEqual(await tv.page.locator(".profile-style-row button").allInnerTexts(), ["Vehicles", "Barnyard"]);
        if (edit) {
            assert.equal(await tv.page.getByRole("button", { name: "Barnyard" }).getAttribute("aria-pressed"), "true");
            assert.equal(await tv.page.getByRole("button", { name: "Cow", exact: true }).getAttribute("aria-pressed"), "true");
        }
        await tv.page.getByRole("button", { name: "Vehicles" }).click();
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("ArrowRight");
        const choice = tv.page.getByRole("button", { name: "Little red tractor" });
        assert.equal(await choice.evaluate(node => document.activeElement === node), true);
        await tv.page.keyboard.press("Enter");
        assert.equal(await choice.getAttribute("aria-pressed"), "true");
        await showsTractor(choice);
        await showsTractor(tv.page.locator(".profile-create-preview"));
        await tv.page.locator("#create-profile-name").fill("Sam");
        await tv.page.locator('[data-focus="create-submit"]').click();
        await screenIs(tv, "profiles");
        await showsTractor(tv.page.locator(`[data-focus="profile:${id}"]`));
        assert.deepEqual(tv.fake.requests.filter(r => r.method === method && r.path === target).map(r => [r.headers["x-profile-id"], r.body]), [
            ["p-owner", { name: "Sam", avatar: "preset:farm-red-tractor", ...(!edit && { is_child: false }) }],
        ]);
        assert.equal(catalogReads(tv).length, 1);
        if (!edit) await tv.page.locator('[data-focus="manage-profiles"]').click();
        await tv.page.locator(`[data-focus="profile:${id}"]`).click();
        await screenIs(tv, "profile-create");
        assert.equal(await choice.getAttribute("aria-pressed"), "true");
        await showsTractor(tv.page.locator(".profile-create-preview"));
        assert.deepEqual(catalogReads(tv).map(r => r.path), [avatarCatalog, avatarCatalog]);
    });
}

tvTest("Profile pictures: clearing the saved choice keeps its category and sends only an explicit clear", async tv => {
    tv.fake.script(avatarCatalog, { status: 200, body: pictures });
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await tv.page.getByRole("button", { name: "Cow", exact: true }).click();
    assert.equal(await tv.page.getByRole("button", { name: "Barnyard" }).getAttribute("aria-pressed"), "true");
    assert.equal(await tv.focused(), "preset:0");
    assert.equal(await tv.page.locator(".profile-create-preview img").count(), 0);
    tv.fake.script("/profiles/p-kid", { status: 200, body: { ...profile("p-kid", "Kid"), avatar: "", avatar_url: undefined } });
    await tv.page.locator('[data-focus="create-submit"]').click();
    await screenIs(tv, "profiles");
    assert.deepEqual(profileWrites(tv).map(r => r.body), [{ avatar: null }]);
    assert.deepEqual(catalogReads(tv).map(r => r.path), [avatarCatalog]);
});

tvTest("Profile pictures: Initials keeps its row while removing the saved picture", async tv => {
    tv.fake.script(avatarCatalog, { status: 200, body: pictures });
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    const initials = tv.page.locator('[data-focus="avatar-initials"]');
    await initials.click();
    assert.equal(await tv.page.locator(".profile-create-preview img").count(), 0);
    assert.equal(await initials.count(), 1, "Initials remains mounted after clearing the picture");
    assert.equal(await tv.focused(), "avatar-initials", "focus stays on the Initials row");
    // Focus scales the row, which also anchors the tick, so check the resting row.
    await tv.page.locator('[data-focus="create-name"]').focus();
    await tv.eventually(async () => await initials.evaluate(node => getComputedStyle(node).transform) === "none", "the Initials row settled");
    for (const direction of ["ltr", "rtl"]) {
        const gaps = await initials.evaluate((node, dir) => {
            (node as HTMLElement).dir = dir;
            const row = node.getBoundingClientRect(), tick = node.querySelector(".settings-checkmark")!.getBoundingClientRect();
            return { end: dir === "ltr" ? row.right - tick.right : tick.left - row.left, middle: tick.top + tick.height / 2 - row.top - row.height / 2 };
        }, direction);
        assert.ok(Math.abs(gaps.end - 26) < 1 && Math.abs(gaps.middle) < 1, `the tick sits at the end of its row (${direction}): ${JSON.stringify(gaps)}`);
    }
    tv.fake.script("/profiles/p-kid", { status: 200, body: { ...profile("p-kid", "Kid"), avatar: "", avatar_url: undefined } });
    await tv.page.locator('[data-focus="create-submit"]').click();
    await screenIs(tv, "profiles");
    assert.deepEqual(profileWrites(tv).map(r => r.body), [{ avatar: null }]);
});

tvTest("Profile pictures: the editor's own fresh read decides which pictures the server supports", async tv => {
    tv.fake.profiles.farm_avatars_supported = true;
    await manageProfiles(tv);
    tv.fake.profiles.farm_avatars_supported = false;
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="shuffle-avatars"]').waitFor();
    assert.deepEqual(catalogReads(tv), []);
});

for (const outcome of ["pending", "late", "missing", "failure", "malformed"] as const) {
    tvTest(`Profile pictures: a ${outcome} catalog leaves an upload, focus and rename alone`, async tv => {
        const owner = { ...profile("p-owner", "Laura"), is_primary: true };
        const kid = { ...profile("p-kid", "Kid"), avatar: "upload:photo", avatar_url: "/art/private.webp", avatar_source: "upload" };
        tv.fake.profiles = { items: [owner, kid], farm_avatars_supported: true };
        const hold = tv.fake.hold(avatarCatalog, true);
        tv.fake.script(avatarCatalog, outcome === "missing" ? { status: 404 } : outcome === "failure" ? { status: 503 }
            : { status: 200, body: outcome === "malformed" ? { categories: [] } : pictures });
        await manageProfiles(tv);
        await tv.page.locator('[data-focus="profile:p-kid"]').click();
        await screenIs(tv, "profile-create");
        const name = tv.page.locator("#create-profile-name");
        await name.fill("New name");
        const original = await name.elementHandle();
        assert.ok(original);
        assert.equal(await tv.page.locator(".profile-preset").count(), 0);
        if (outcome !== "pending") {
            hold.release();
            await tv.page.locator(".profile-preset").first().waitFor();
            assert.equal(await original.evaluate(node => node === document.activeElement), true);
            assert.equal(await name.inputValue(), "New name");
            if (outcome === "late") await tv.page.getByRole("button", { name: "Barnyard" }).click();
            else {
                assert.deepEqual(await tv.page.locator(".profile-style-row button").allInnerTexts(), ["Animals", "Farmers", "Harvest", "Buildings", "Machines"]);
                assert.equal(await tv.page.locator(".profile-preset").count(), 12);
            }
        }
        assert.equal(await tv.page.locator(".profile-create-preview img").getAttribute("src"), "https://silo.example.test/art/private.webp");
        tv.fake.script("/profiles/p-kid", { status: 200, body: { ...kid, name: "New name" } });
        await tv.page.locator('[data-focus="create-submit"]').click();
        await screenIs(tv, "profiles");
        hold.release();
        await tv.eventually(async () => !tv.pendingReplies, "closed editor releases the picture request");
        assert.deepEqual(profileWrites(tv).map(r => r.body), [{ name: "New name" }]);
        assert.deepEqual(catalogReads(tv).map(r => r.path), [avatarCatalog]);
        assert.equal(await tv.focused(), "profile:p-kid");
    });
}

tvTest("Profile pictures: create without a choice omits the picture while the catalog is pending", async tv => {
    const hold = tv.fake.hold(avatarCatalog, true);
    tv.fake.script(avatarCatalog, { status: 200, body: pictures });
    await picker(tv);
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.fill("#create-profile-name", "Riley");
    await tv.page.fill("#create-profile-pin", "4321");
    tv.fake.script("/profiles", { status: 409 });
    await tv.page.locator('[data-focus="create-submit"]').click();
    await tv.page.getByRole("alertdialog").waitFor();
    hold.release();
    await tv.eventually(async () => !tv.pendingReplies, "the catalog arrived behind the refusal");
    assert.equal(await tv.focused(), "refusal-ok");
    await tv.page.keyboard.press("Enter");
    await tv.page.locator(".profile-preset").first().waitFor();
    assert.equal(await tv.page.locator("#create-profile-name").inputValue(), "Riley");
    assert.equal(await tv.page.locator(".profile-preset[aria-pressed=true]").count(), 0);
    assert.deepEqual(tv.fake.requests.filter(r => r.method === "POST" && r.path === "/profiles").map(r => r.body),
        [{ name: "Riley", pin: "4321", is_child: false }]);
    assert.deepEqual(catalogReads(tv).map(r => r.path), [avatarCatalog]);
});

tvTest("Profile pictures: changing Child holds the scrolled row and Delete uses destructive focus", async tv => {
    tv.fake.script(avatarCatalog, { status: 200, body: fixture("get_avatar_catalog_ok") });
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator(".profile-preset").first().waitFor();
    const toggle = tv.page.locator('[data-focus="create-child"]');
    await toggle.focus();
    const column = tv.page.locator(".profile-create-controls");
    const before = await column.evaluate(node => {
        node.scrollTop += 80;
        return node.scrollTop;
    });
    assert.ok(before > 0);
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "create-child");
    assert.equal(await column.evaluate(node => node.scrollTop), before);
    assert.deepEqual(await focusedButtonColors(tv, "delete-profile"), ["rgb(237, 237, 237)", "rgb(210, 47, 63)"]);
    assert.deepEqual(profileWrites(tv), []);
});

tvTest("Profile editor Settings rows keep their title, value and switch aligned", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    for (const [key, help] of [["create-child", "newProfile.childDetail"], ["edit-requests", "newProfile.requestsAllowedHelp"]] as const) {
        const described = await tv.page.locator(`[data-focus="${key}"]`).evaluate(node => document.getElementById(node.getAttribute("aria-describedby") ?? "")?.textContent);
        assert.equal(described, translate(help), `${key} is described by its help text`);
    }
    assert.equal(await tv.page.locator(".profile-settings-row .profile-create-switch-detail").count(), 2);
    assert.equal(await tv.page.locator('[data-focus="avatar-initials"]').innerText(), "Use Initials");
    const rows = await tv.page.locator('[data-focus="create-rating"], [data-focus="edit-age"], [data-focus="edit-quality"], [data-focus="create-submit"]').evaluateAll(nodes =>
        nodes.map(node => { const { width, height, top } = node.getBoundingClientRect(); return [width, height, top]; }));
    assert.deepEqual(rows.map(([width, height]) => [width, height]), Array(4).fill([1160, 62]));
    assert.equal(rows[1]![2]! - rows[0]![2]!, 72);
    assert.equal(rows[2]![2]! - rows[1]![2]!, 72);
    const layout = await tv.page.locator('[data-focus="edit-quality"], [data-focus="edit-requests"]').evaluateAll(nodes => nodes.map(node => {
        const title = node.querySelector<HTMLElement>(".profile-create-switch-text, .settings-row-title")!;
        const value = node.querySelector<HTMLElement>(".settings-row-value");
        const indicator = node.querySelector<HTMLElement>(".settings-switch");
        const row = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
            display: style.display,
            border: style.border,
            paddingRight: Number.parseFloat(style.paddingRight),
            titleCenter: title.getBoundingClientRect().top + title.getBoundingClientRect().height / 2,
            titleRight: title.getBoundingClientRect().right,
            valueLeft: value?.getBoundingClientRect().left ?? null,
            switchCenter: indicator === null ? null : indicator.getBoundingClientRect().top + indicator.getBoundingClientRect().height / 2,
            switchRight: indicator?.getBoundingClientRect().right ?? null,
            rowRight: row.right,
        };
    }));
    assert.deepEqual(layout.map(item => item.display), ["flex", "flex"]);
    assert.deepEqual(layout.map(item => item.border), ["0px none rgb(237, 237, 237)", "0px none rgb(237, 237, 237)"]);
    assert.ok(layout[0]!.valueLeft! - layout[0]!.titleRight >= 14, JSON.stringify(layout[0]));
    assert.ok(Math.abs(layout[1]!.titleCenter - layout[1]!.switchCenter!) < 1, JSON.stringify(layout[1]));
    assert.ok(Math.abs(layout[1]!.switchRight! - (layout[1]!.rowRight - layout[1]!.paddingRight)) < 1, JSON.stringify(layout[1]));
    const focused = tv.page.locator('[data-focus="edit-quality"]');
    await focused.focus();
    const focusedColors = await focused.evaluate(node => [getComputedStyle(node).backgroundColor, getComputedStyle(node).color]);
    assert.deepEqual(focusedColors, ["rgb(244, 244, 247)", "rgb(6, 6, 8)"]);
    const deleted = tv.page.locator('[data-focus="delete-profile"]');
    const deleteLayout = await deleted.evaluate(node => {
        const style = getComputedStyle(node);
        const parent = node.parentElement!;
        const parentStyle = getComputedStyle(parent);
        return { display: style.display, width: node.getBoundingClientRect().width, parentWidth: node.parentElement?.getBoundingClientRect().width ?? 0,
            parentContentWidth: parent.getBoundingClientRect().width - Number.parseFloat(parentStyle.paddingLeft) - Number.parseFloat(parentStyle.paddingRight),
            justify: style.justifyContent, color: style.color };
    });
    assert.equal(deleteLayout.display, "flex");
    assert.ok(Math.abs(deleteLayout.width - deleteLayout.parentContentWidth) < 1, JSON.stringify(deleteLayout));
    assert.equal(deleteLayout.justify, "center");
    assert.equal(deleteLayout.color, "rgb(255, 69, 58)");
});

tvTest("Profile editor keeps the next rows in view while Down and Up are held", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    const gaps = (): Promise<{ above: number; below: number; top: number; end: number }> => tv.page.evaluate(() => {
        const column = document.querySelector<HTMLElement>(".profile-create-controls")!;
        const view = column.getBoundingClientRect(), row = document.activeElement!.getBoundingClientRect();
        return { above: row.top - view.top, below: view.bottom - row.bottom, top: column.scrollTop, end: column.scrollHeight - column.clientHeight - column.scrollTop };
    });
    // Repeated presses with no release, as a held remote button sends.
    for (const [code, last, clear] of [[40, "delete-profile", "below"], [38, "avatar-initials", "above"]] as const) {
        for (let i = 0; i < 24 && await tv.focused() !== last; i++) {
            await tv.down(code, i > 0);
            await tv.eventually(async () => {
                const gap = await gaps();
                return gap[clear] >= 150 || (clear === "below" ? gap.end : gap.top) < 1;
            }, `room past ${await tv.focused()}`);
        }
        assert.equal(await tv.focused(), last);
        await tv.up(code);
    }
});

for (const [row, close] of [["edit-quality", "Back"], ["edit-quality", "Select"], ["create-rating", "Back"]] as const) {
    tvTest(`Profile editor ignores a cancelled rating press before opening ${row} with the remote (${close})`, async tv => {
        tv.fake.script(avatarCatalog, { status: 200, body: fixture("get_avatar_catalog_ok") });
        await manageProfiles(tv);
        await tv.page.locator('[data-focus="profile:p-kid"]').click();
        await tv.page.locator(".profile-preset").first().waitFor();
        const column = tv.page.locator(".profile-create-controls");
        const scroll = () => column.evaluate(node => node.scrollTop);
        const rating = tv.page.locator('[data-focus="create-rating"]');
        await rating.focus();
        await rating.hover();
        const pressed = await scroll();
        await tv.page.mouse.down();
        await tv.page.locator(".profile-create-preview").hover();
        await tv.page.mouse.up();
        await screenIs(tv, "profile-create");
        await column.hover();
        await tv.page.mouse.wheel(0, 140);
        await tv.eventually(async () => await scroll() === pressed + 140, "the form scrolled after release");
        if (row === "edit-quality") {
            await tv.page.keyboard.press("ArrowDown");
            await tv.page.keyboard.press("ArrowDown");
            await tv.page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
        }
        assert.equal(await tv.focused(), row);
        const before = await scroll();
        assert.notEqual(before, pressed);
        await tv.page.keyboard.press("Enter");
        await screenIs(tv, "profile-create:picker");
        assert.equal(await scroll(), before, "opening the list keeps the current offset");
        if (close === "Back") await tv.remote(BACK);
        else {
            await tv.page.keyboard.press("ArrowUp");
            assert.equal(await tv.focused(), "quality:");
            await tv.page.keyboard.press("Enter");
        }
        await screenIs(tv, "profile-create");
        assert.equal(await tv.focused(), row);
        assert.equal(await scroll(), before);
        assert.deepEqual(profileWrites(tv), []);
    });
}

tvTest("Profile editor keeps the offset of a completed limit press even when focus scrolls the form", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    const age = tv.page.locator('[data-focus="edit-age"]');
    await age.hover();
    const column = tv.page.locator(".profile-create-controls");
    const before = await column.evaluate(node => node.scrollTop);
    await age.evaluate(node => node.addEventListener("focus", () => {
        requestAnimationFrame(() => { node.closest(".profile-create-controls")!.scrollTop += 12; });
    }, { once: true }));
    await tv.page.mouse.down();
    assert.equal(await tv.focused(), "edit-age");
    await tv.eventually(async () => await column.evaluate(node => node.scrollTop) === before + 12, "focus moved the form during the press");
    await tv.page.locator(".profile-create-preview").hover();
    await age.hover();
    await tv.page.mouse.up();
    await screenIs(tv, "profile-create:picker");
    assert.equal(await column.evaluate(node => node.scrollTop), before);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "edit-age");
    assert.equal(await column.evaluate(node => node.scrollTop), before);
    assert.deepEqual(profileWrites(tv), []);
});

tvTest("Profile editor keeps the current offset when the remote opens a limit during a held press", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    const column = tv.page.locator(".profile-create-controls");
    await tv.page.locator('[data-focus="edit-age"]').hover();
    await tv.page.mouse.down();
    assert.equal(await tv.focused(), "edit-age");
    const before = await column.evaluate(node => node.scrollTop += 12);
    // Older TVs send a remote click as a MouseEvent, without a pointerId to tell it from the press.
    await tv.page.locator('[data-focus="edit-age"]').evaluate(node => node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    await screenIs(tv, "profile-create:picker");
    assert.equal(await column.evaluate(node => node.scrollTop), before);
    await tv.page.mouse.up();
});

tvTest("Profile editor picker keeps the form behind it and restores scroll", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    const column = tv.page.locator(".profile-create-controls");
    const before = await column.evaluate(node => { node.scrollTop = 80; return node.scrollTop; });
    await tv.page.locator('[data-focus="edit-quality"]').evaluate(node => (node as HTMLElement).focus({ preventScroll: true }));
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profile-create:picker");
    await assertPickerFits(tv, 3);
    assert.ok(before > 0, "the form was scrolled before opening the list");
    assert.equal(await column.evaluate(node => node.scrollTop), before, "opening the list holds the form in place");
    const behind = await tv.page.locator('[data-screen="profile-create:picker"]').evaluate(node => ({
        width: node.getBoundingClientRect().width,
        paddingLeft: Number.parseFloat(getComputedStyle(node).paddingLeft),
        header: node.querySelector(".profile-create-header")?.getBoundingClientRect().width ?? 0,
        body: node.querySelector(".profile-create-body")?.getBoundingClientRect().width ?? 0,
        scrim: node.querySelector(".settings-modal-scrim")?.getBoundingClientRect().width ?? 0,
    }));
    assert.deepEqual([behind.width, behind.paddingLeft], [1920, 160]);
    assert.ok(behind.header > 0 && behind.body > 0 && behind.scrim > 0, JSON.stringify(behind));
    const focusedOptionColors = await tv.page.locator('[role="radio"][aria-checked="true"]').evaluate(node => [getComputedStyle(node).backgroundColor, getComputedStyle(node).color]);
    assert.deepEqual(focusedOptionColors, ["rgb(244, 244, 247)", "rgb(6, 6, 8)"]);
    await tv.remote(BACK);
    await screenIs(tv, "profile-create");
    assert.equal(await column.evaluate(node => node.scrollTop), before);
});

for (const performanceMode of [false, true]) {
    tvTest(`Profile editor picker uses Settings focus on current and other options (Performance Mode: ${performanceMode})`, async tv => {
        await manageProfiles(tv);
        await tv.page.evaluate(enabled => document.documentElement.toggleAttribute("data-performance-mode", enabled), performanceMode);
        await tv.page.locator('[data-focus="profile:p-kid"]').click();
        await screenIs(tv, "profile-create");
        await tv.page.locator('[data-focus="edit-quality"]').click();
        await screenIs(tv, "profile-create:picker");
        const focused = tv.page.locator('[role="radio"]:focus');
        for (const checked of ["true", "false"]) {
            if (checked === "false") await tv.page.keyboard.press("ArrowDown");
            assert.equal(await focused.getAttribute("aria-checked"), checked);
            const look = await focused.evaluate(node => {
                node.getAnimations().forEach(animation => animation.finish());
                const style = getComputedStyle(node);
                return [style.backgroundColor, style.color, style.boxShadow];
            });
            assert.deepEqual(look, ["rgb(244, 244, 247)", "rgb(6, 6, 8)", performanceMode ? "none" : "rgba(0, 0, 0, 0.55) 0px 9px 22px 0px"]);
        }
    });
}

tvTest("Profile editor keeps an open picker through a late language catalog", async tv => {
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="edit-quality"]').click();
    await screenIs(tv, "profile-create:picker");
    const option = tv.page.locator('[role="radio"][aria-checked="true"]');
    await tv.page.evaluate(() => {
        window.harness.showLanguage("de");
        window.harness.landLanguage("de", { "common.loading": "Wird geladen", "profiles.edit.title": "Profil bearbeiten" });
    });
    await tv.page.waitForTimeout(0);
    assert.equal(await tv.screen(), "profile-create:picker");
    assert.equal(await option.evaluate(node => node.isConnected), true);
    await tv.remote(BACK);
    await screenIs(tv, "profile-create");
    assert.equal(await tv.page.locator(".profile-create-title").innerText(), "Profil bearbeiten");
});

tvTest("Profile editor keeps picker focus when pictures arrive late", async tv => {
    const hold = tv.fake.hold(avatarCatalog, true);
    tv.fake.script(avatarCatalog, { status: 200, body: pictures });
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.page.locator('[data-focus="edit-quality"]').click();
    await screenIs(tv, "profile-create:picker");
    const selected = tv.page.locator('[role="radio"][aria-checked="true"]');
    const selectedKey = await selected.getAttribute("data-focus");
    assert.ok(selectedKey);
    await tv.page.evaluate(() => {
        const calls: string[] = [];
        const original = HTMLElement.prototype.focus;
        HTMLElement.prototype.focus = function (options?: FocusOptions) {
            calls.push(this.dataset.focus ?? "");
            return original.call(this, options);
        };
        (window as unknown as { __profileFocusCalls: string[] }).__profileFocusCalls = calls;
        document.querySelector<HTMLElement>('[data-focus="avatar-initials"]')?.focus();
        calls.length = 0;
    });
    hold.release();
    await tv.page.locator(".profile-preset").first().waitFor();
    assert.equal(await tv.screen(), "profile-create:picker");
    assert.deepEqual(await tv.page.evaluate(() => (window as unknown as { __profileFocusCalls: string[] }).__profileFocusCalls), []);
    await selected.focus();
    assert.equal(await tv.focused(), selectedKey, "a late picture catalog keeps focus in the open picker");
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profile-create");
    assert.equal(await tv.page.locator('[data-focus="edit-quality"] .settings-row-value').innerText(), "4K (2160p)");
});

for (const close of ["Back", "Select"]) {
    tvTest(`Profile editor returns to the same row on screen when pictures arrive behind an open list (${close})`, async tv => {
        const hold = tv.fake.hold(avatarCatalog, true);
        tv.fake.script(avatarCatalog, { status: 200, body: pictures });
        await manageProfiles(tv);
        await tv.page.locator('[data-focus="profile:p-kid"]').click();
        await screenIs(tv, "profile-create");
        const row = tv.page.locator('[data-focus="edit-quality"]');
        const rowTop = (): Promise<number> => row.evaluate(node => {
            node.getAnimations().forEach(animation => animation.finish());
            return node.getBoundingClientRect().top - node.closest(".profile-create-controls")!.getBoundingClientRect().top;
        });
        await row.focus();
        const before = await rowTop();
        await tv.page.keyboard.press("Enter");
        await screenIs(tv, "profile-create:picker");
        hold.release();
        await tv.page.locator(".profile-preset").first().waitFor();
        if (close === "Back") await tv.remote(BACK);
        else await tv.page.keyboard.press("Enter");
        await screenIs(tv, "profile-create");
        assert.equal(await tv.focused(), "edit-quality");
        const after = await rowTop();
        assert.ok(Math.abs(after - before) < 1, `the row stays at ${before}, not ${after}`);
    });
}

tvTest("Profile editor names current limit values and preserves an unknown age", async tv => {
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    tv.fake.profiles = { ...tv.fake.profiles, items: items.map((item, index) => index === 1 && typeof item === "object" && item !== null
        ? { ...item, is_child: true, max_content_rating: "PG", max_advisory_age: 0, require_advisory_age: false } : item) };
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    assert.equal(await tv.page.locator('[data-focus="edit-quality"]').getAttribute("aria-label"), "Maximum playback quality, 1080p");
    assert.equal(await tv.page.locator('[data-focus="create-rating"]').getAttribute("aria-label"), "Maximum content rating, PG / TV-PG / TV-Y7");
    assert.equal(await tv.page.locator('[data-focus="edit-age"] .settings-row-value').innerText(), "0");
    await tv.page.locator('[data-focus="edit-age"]').click();
    assert.equal(await tv.page.getByRole("radio", { name: "0", exact: true }).getAttribute("aria-checked"), "true");
});

tvTest("Profile editor keeps Initials after pictures and while the catalog is loading", async tv => {
    const hold = tv.fake.hold(avatarCatalog, true);
    tv.fake.script(avatarCatalog, { status: 200, body: pictures });
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    const loadingInitials = tv.page.locator('[data-focus="avatar-initials"]');
    assert.equal(await loadingInitials.count(), 1);
    await loadingInitials.focus();
    assert.equal(await tv.focused(), "avatar-initials");
    hold.release();
    await tv.page.locator(".profile-preset").first().waitFor();
    assert.equal(await tv.focused(), "avatar-initials");
    const order = await tv.page.locator(".profile-create-controls [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
    assert.ok(order.indexOf("avatar-initials") > order.findIndex(item => item === "category:vehicles"), JSON.stringify(order));
    assert.ok(order.indexOf("avatar-initials") < order.findIndex(item => item === "create-name"), JSON.stringify(order));
});

const supportPath = "/capabilities/title-allowances";
const available = { status: 200, body: { state: "available", allowed: true, revision: "1", server_collections: true } };
const titlesPath = "/profiles/p-kid/allowed-titles";
const firstPage = titlesPath + "?limit=50";
const moreTitles = firstPage + "&cursor=cursor%2F%2B%3D";
const allowedRow = '[data-focus="edit-allowed-titles"]';
const titleReads = (tv: Tv) => tv.fake.paths().filter(path => path.includes("allowed-titles") || path.includes(supportPath));
const pageOf = (names: string[], more = false) => ({ status: 200, body: {
    items: names.map(name => ({ content_id: "movie:" + name, title: name, type: "movie", year: 1995 })),
    page: more ? { has_more: true, next_cursor: "cursor/+=" } : { has_more: false },
} });

async function editLimited(tv: Tv, support = true): Promise<void> {
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    tv.fake.profiles.items = [items[0], { ...items[1], is_child: false, max_content_rating: "PG" }];
    if (support) tv.fake.script(supportPath, available);
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "profile-create");
    await tv.eventually(async () => titleReads(tv).length === 1 && tv.pendingReplies === 0, "one support check");
}

for (const reply of [{ status: 404 }, { status: 200, body: { state: "unsupported", allowed: false } },
    { status: 200, body: { state: "available", allowed: false } }]) {
    tvTest(`Allowed titles hides unsupported or unavailable access (${JSON.stringify(reply)})`, async tv => {
        tv.fake.script(supportPath, reply);
        await editLimited(tv, false);
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.page.locator(allowedRow).count(), 0);
        assert.equal(await tv.page.locator('[role="alert"]').count(), 0);
        assert.deepEqual(titleReads(tv), ["GET " + supportPath]);
    });
}

tvTest("Allowed titles has no requests for New Profile, Primary or an unsaved maturity limit", async tv => {
    await picker(tv);
    await tv.page.locator('[data-focus="add-profile"]').click();
    await tv.page.locator('[data-focus="create-child"]').click();
    assert.equal(await tv.page.locator(allowedRow).count(), 0);
    await tv.remote(BACK);
    await tv.page.locator('[data-focus="manage-profiles"]').click();
    for (const id of ["p-owner", "p-kid"]) {
        await tv.page.locator(`[data-focus="profile:${id}"]`).click();
        await tv.page.locator('[data-focus="create-rating"]').click();
        await tv.page.getByRole("radio", { name: "G / TV-G", exact: true }).click();
        assert.equal(await tv.page.locator(allowedRow).count(), 0);
        await tv.remote(BACK);
    }
    assert.deepEqual(titleReads(tv), []);
});

tvTest("Allowed titles keeps the support retry focused while busy, after failure and on success", async tv => {
    tv.fake.script(supportPath, { status: 503 }, { status: 200, body: {} }, available);
    await editLimited(tv, false);
    const row = tv.page.locator(allowedRow);
    await shows(tv, "Silo couldn’t check whether you can allow individual titles.");
    assert.equal(await row.innerText(), "Try Again");
    const held = tv.fake.hold(supportPath);
    await row.click();
    await tv.eventually(async () => tv.fake.heldReplies === 1, "support retry");
    assert.equal(await tv.focused(), "edit-allowed-titles");
    await tv.page.keyboard.press("Enter");
    held.release();
    await tv.page.locator(allowedRow + ':not([aria-busy="true"])').waitFor();
    assert.equal(await tv.focused(), "edit-allowed-titles");
    assert.equal(await row.innerText(), "Try Again");
    await tv.page.keyboard.press("Enter");
    await shows(tv, "Allowed titles");
    assert.equal(await tv.focused(), "edit-allowed-titles");
    await tv.page.keyboard.press("ArrowUp");
    assert.equal(await tv.focused(), "edit-quality");
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "edit-requests");
    assert.deepEqual(titleReads(tv), Array(3).fill("GET " + supportPath));
});

tvTest("Allowed titles keeps the draft and scroll while loading, retrying and paging", async tv => {
    tv.fake.script(firstPage, { status: 503 }, pageOf(["Heat"], true));
    tv.fake.script(moreTitles, { status: 503 }, pageOf(["Heat", "Alien"]));
    await editLimited(tv);
    await tv.page.locator("#create-profile-name").fill("Sam");
    await tv.page.locator("#create-profile-pin").fill("1234");
    await tv.page.locator('[data-focus="create-rating"]').click();
    await tv.page.getByRole("radio", { name: "Any", exact: true }).click();
    const row = tv.page.locator(allowedRow);
    await row.focus();
    const scroll = () => tv.page.locator(".profile-create-controls").evaluate(node => node.scrollTop);
    const before = await scroll();
    assert.ok(before > 0);
    const held = tv.fake.hold(firstPage);
    await tv.page.keyboard.press("Enter");
    await screenIs(tv, "profile-create:allowed-titles");
    await tv.page.getByRole("status").waitFor();
    assert.equal(await tv.focused(), "allowed-done");
    held.release();
    const retry = tv.page.getByRole("button", { name: "Retry" });
    await retry.waitFor();
    assert.equal(await tv.focused(), "allowed-retry");
    await tv.page.keyboard.press("Enter");
    const heat = tv.page.getByRole("button", { name: "Stop allowing Heat" });
    await heat.waitFor();
    assert.match(await heat.innerText(), /1995/);
    assert.equal(await tv.focused(), "allowed:movie:Heat");
    await tv.page.getByRole("button", { name: "Show more" }).click();
    await retry.waitFor();
    assert.equal(await heat.count(), 1);
    assert.equal(await tv.focused(), "allowed-retry");
    await tv.page.keyboard.press("Enter");
    await tv.page.getByRole("button", { name: "Stop allowing Alien" }).waitFor();
    assert.equal(await heat.count(), 1);
    assert.equal(await tv.focused(), "allowed:movie:Alien");
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "edit-allowed-titles");
    assert.equal(await scroll(), before);
    assert.equal(await tv.page.locator("#create-profile-name").inputValue(), "Sam");
    assert.equal(await tv.page.locator("#create-profile-pin").inputValue(), "1234");
    assert.deepEqual(titleReads(tv), [supportPath, firstPage, firstPage, moreTitles, moreTitles].map(path => "GET " + path));
    tv.fake.script("/profiles/p-kid", { status: 200, body: profile("p-kid", "Sam") });
    await tv.page.getByRole("button", { name: "Save", exact: true }).click();
    await screenIs(tv, "profiles");
    assert.deepEqual(profileWrites(tv).map(r => r.body), [{ name: "Sam", pin: "1234", max_content_rating: null }]);
});

tvTest("Allowed titles removes once, keeps confirmed changes on failed refresh and focuses next, previous then Done", async tv => {
    tv.fake.script(firstPage, pageOf(["A", "B", "C"]), { status: 503 }, pageOf(["A", "C"]), pageOf(["A"]), pageOf([]));
    const remove = (id: string) => titlesPath + "/movie%3A" + id;
    for (const id of ["A", "B", "C"]) tv.fake.script(remove(id), { status: 204 });
    await editLimited(tv);
    await tv.page.locator(allowedRow).click();
    const held = tv.fake.hold(remove("B"));
    await tv.page.getByRole("button", { name: "Stop allowing B" }).click();
    await tv.eventually(async () => tv.fake.heldReplies === 1, "one removal");
    await tv.page.keyboard.press("Enter");
    await tv.remote(BACK);
    assert.equal(await tv.screen(), "profile-create:allowed-titles");
    held.release();
    const retry = tv.page.getByRole("button", { name: "Retry" });
    await retry.waitFor();
    assert.equal(await tv.page.getByRole("button", { name: "Stop allowing B" }).count(), 0);
    assert.equal(await tv.focused(), "allowed:movie:C");
    await retry.click();
    await retry.waitFor({ state: "hidden" });
    await tv.page.getByRole("button", { name: "Stop allowing C" }).click();
    await tv.eventually(async () => await tv.focused() === "allowed:movie:A" && tv.pendingReplies === 0, "previous title");
    await tv.page.keyboard.press("Enter");
    await shows(tv, "No titles allowed yet.");
    assert.equal(await tv.focused(), "allowed-done");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "edit-allowed-titles");
    assert.deepEqual(titleReads(tv), ["GET " + supportPath, "GET " + firstPage, "DELETE " + remove("B"), "GET " + firstPage,
        "GET " + firstPage, "DELETE " + remove("C"), "GET " + firstPage, "DELETE " + remove("A"), "GET " + firstPage]);
    assert.deepEqual(profileWrites(tv).map(r => r.body), [undefined, undefined, undefined]);
});

tvTest("Allowed titles keeps a refused title local and checks a lost answer before allowing another removal", async tv => {
    const path = titlesPath + "/movie%3AA";
    tv.fake.script(firstPage, pageOf(["A"]), { status: 503 }, pageOf(["A"]));
    tv.fake.script(path, problem(403, "forbidden", "private server text"), { status: 204 });
    await editLimited(tv);
    await tv.page.locator(allowedRow).click();
    const title = tv.page.getByRole("button", { name: "Stop allowing A" });
    await title.click();
    const alert = tv.page.getByRole("alert");
    await alert.waitFor();
    assert.equal(await alert.innerText(), translate("requests.error.permission"));
    assert.equal(await tv.page.getByText("private server text").count(), 0);
    assert.equal(await tv.focused(), "allowed:movie:A");
    assert.deepEqual(titleReads(tv), ["GET " + supportPath, "GET " + firstPage, "DELETE " + path]);
    tv.fake.dropNextAnswer(path);
    await tv.page.keyboard.press("Enter");
    await shows(tv, translate("profiles.edit.unconfirmed"));
    assert.equal(await title.count(), 1);
    await tv.page.keyboard.press("Enter");
    await tv.page.getByRole("button", { name: "Retry" }).click();
    await alert.waitFor({ state: "hidden" });
    assert.equal(await tv.focused(), "allowed:movie:A");
    assert.deepEqual(titleReads(tv), ["GET " + supportPath, "GET " + firstPage, "DELETE " + path, "DELETE " + path, "GET " + firstPage, "GET " + firstPage]);
});

tvTest("Allowed titles says when a removal with a lost answer did not happen", async tv => {
    const path = titlesPath + "/movie%3AA";
    tv.fake.script(firstPage, pageOf(["A"]), pageOf(["A"]), pageOf([]));
    tv.fake.script(path, { status: 204 }, { status: 204 });
    await editLimited(tv);
    await tv.page.locator(allowedRow).click();
    tv.fake.dropNextAnswer(path);
    await tv.page.getByRole("button", { name: "Stop allowing A" }).click();
    await shows(tv, translate("shell.error.generic"));
    assert.equal(await tv.focused(), "allowed:movie:A");
    await tv.page.keyboard.press("Enter");
    await shows(tv, "No titles allowed yet.");
    assert.deepEqual(titleReads(tv).slice(2), ["DELETE " + path, "GET " + firstPage, "DELETE " + path, "GET " + firstPage]);
});

tvTest("Allowed titles ignores a stale answer after Back and cancels the editor's pending check", async tv => {
    tv.fake.script(firstPage, pageOf(["A"]), pageOf(["A"]), pageOf([]));
    tv.fake.script(titlesPath + "/movie%3AA", { status: 204 });
    const stale = tv.fake.hold(firstPage, true);
    await editLimited(tv);
    await tv.page.locator(allowedRow).click();
    await tv.eventually(async () => tv.fake.heldReplies === 1, "older read");
    await tv.remote(BACK);
    await tv.page.locator(allowedRow).click();
    await tv.page.getByRole("button", { name: "Stop allowing A" }).click();
    await shows(tv, "No titles allowed yet.");
    stale.release();
    await tv.eventually(async () => tv.pendingReplies === 0, "older reply returned");
    await tv.page.keyboard.press("ArrowUp");
    assert.equal(await tv.focused(), "allowed-done");
    assert.equal(await tv.page.getByRole("button", { name: "Stop allowing A" }).count(), 0);
    await tv.remote(BACK);
    await tv.remote(BACK);
    const late = tv.fake.hold(supportPath, true);
    tv.fake.script(supportPath, available);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await tv.eventually(async () => tv.fake.heldReplies === 1, "support check");
    await tv.remote(BACK);
    late.release();
    await screenIs(tv, "profiles");
    assert.equal(await tv.focused(), "profile:p-kid");
    assert.deepEqual(titleReads(tv), ["GET " + supportPath, "GET " + firstPage, "GET " + firstPage, "DELETE " + titlesPath + "/movie%3AA", "GET " + firstPage, "GET " + supportPath]);
});

tvTest("Allowed titles arrives without interrupting typing and follows the row when pictures arrive on the page", async tv => {
    const picturesHeld = tv.fake.hold(avatarCatalog);
    tv.fake.script(avatarCatalog, { status: 200, body: pictures });
    const check = tv.fake.hold(supportPath);
    tv.fake.script(supportPath, available);
    tv.fake.script(firstPage, pageOf([]));
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    tv.fake.profiles.items = [items[0], { ...items[1], max_advisory_age: 9 }];
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    const name = tv.page.locator("#create-profile-name");
    await name.fill("New name");
    const field = await name.elementHandle();
    check.release();
    const row = tv.page.locator(allowedRow);
    await tv.eventually(async () => await row.count() === 1, "Allowed titles while typing");
    assert.equal(await field?.evaluate(node => document.activeElement === node), true);
    await row.focus();
    const top = () => row.evaluate(node => {
        node.getAnimations().forEach(animation => animation.finish());
        return node.getBoundingClientRect().top;
    });
    const before = await top();
    await tv.page.keyboard.press("Enter");
    await shows(tv, "No titles allowed yet.");
    picturesHeld.release();
    await tv.eventually(async () => tv.pendingReplies === 0, "pictures arrived");
    await tv.remote(BACK);
    await tv.page.locator(".profile-preset").first().waitFor();
    assert.equal(await tv.focused(), "edit-allowed-titles");
    assert.ok(Math.abs(await top() - before) < 1);
    assert.equal(await name.inputValue(), "New name");
    assert.deepEqual(titleReads(tv), ["GET " + supportPath, "GET " + firstPage]);
});

tvTest("Allowed titles loses access when the Primary PIN proof is revoked during removal", async tv => {
    const items = tv.fake.profiles.items;
    assert.ok(Array.isArray(items));
    tv.fake.changePin("p-owner", "1357");
    tv.fake.profiles.items = [{ ...items[0], has_pin: true }, { ...items[1], max_content_rating: "PG" }];
    tv.fake.script(supportPath, available);
    tv.fake.script(firstPage, pageOf(["A"]));
    const path = titlesPath + "/movie%3AA";
    tv.fake.script(path, problem(403, "profile_verification_required", "Private details"));
    await manageProfiles(tv);
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await screenIs(tv, "pin");
    assert.deepEqual(titleReads(tv), []);
    await enterPin(tv, "1357");
    await tv.page.locator(allowedRow).click();
    await tv.page.getByRole("button", { name: "Stop allowing A" }).click();
    await screenIs(tv, "profiles");
    assert.deepEqual(titleReads(tv), ["GET " + supportPath, "GET " + firstPage, "DELETE " + path]);
    assert.equal(await tv.page.getByText("Private details").count(), 0);
    assert.equal(await tv.page.locator(allowedRow).count(), 0);
});

tvTest("Allowed titles checks every shown page after a lost removal and keeps the next title focused", async tv => {
    const path = titlesPath + "/movie%3AB";
    tv.fake.script(firstPage, pageOf(["A"], true), pageOf(["A"], true));
    tv.fake.script(moreTitles, pageOf(["B", "C"]), pageOf(["C"]));
    tv.fake.script(path, { status: 204 });
    tv.fake.dropNextAnswer(path);
    await editLimited(tv);
    await tv.page.locator(allowedRow).click();
    await tv.page.getByRole("button", { name: "Show more" }).click();
    const title = tv.page.getByRole("button", { name: "Stop allowing B" });
    await title.click();
    await title.waitFor({ state: "detached" });
    assert.equal(await tv.focused(), "allowed:movie:C");
    assert.deepEqual(titleReads(tv), ["GET " + supportPath, "GET " + firstPage, "GET " + moreTitles, "DELETE " + path,
        "GET " + firstPage, "GET " + moreTitles]);
});
