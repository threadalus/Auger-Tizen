// The PIN screen and Add Profile in German and Arabic (silo-apple Screens/Profiles/PINEntryView.swift, AddProfileFromMenu.swift
// and ProfileCreateView): their text reads from the catalog, they follow the shown language instead of carrying lang=en, and
// in Arabic the number pad and form mirror. Text with no Apple key stays English.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { translate } from "../../src/i18n/translate.ts";
import { registerSourceCatalogs } from "../native/support/catalogs.ts";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { suiteBrowser, openTv, type Tv } from "./support/tv.ts";

registerSourceCatalogs();

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const IME_DONE = 65376;
const LEFT = 37;
const text = (key: Parameters<typeof translate>[0], language: string, args?: Parameters<typeof translate>[1]): string => translate(key, args, language);

async function openPin(tv: Tv): Promise<void> {
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.remote(IME_DONE);
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    tv.fake.approve(code);
    await tv.jump(5000);
    await tv.jump(1000);
    await tv.page.locator('[data-screen="profiles"]').waitFor();
    await tv.page.locator('[data-focus="profile:p-kid"]').click();
    await tv.page.locator('[data-screen="pin"]').waitFor();
}

async function withPin(locale: string, body: (tv: Tv) => Promise<void>): Promise<void> {
    const tv = await openTv(browser, { profiles: true, locale });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await openPin(tv);
        await body(tv);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
}

test("the PIN screen reads in German and carries lang=de", async () => {
    await withPin("de-DE", async tv => {
        assert.equal(await tv.page.locator('[data-screen="pin"]').getAttribute("lang"), "de");
        assert.equal(await tv.page.locator(".pin-status").innerText(), text("pin.prompt", "de"));
        assert.equal(await tv.page.locator(".pin-cancel").innerText(), text("common.cancel", "de"));
        assert.equal(await tv.page.locator(".pin-dots").getAttribute("aria-label"), text("pin.progress.digits", "de", { filled: "0", total: 4 }));
        await tv.page.locator('[data-focus="1"]').click();
        assert.equal(await tv.page.locator(".pin-dots").getAttribute("aria-label"), text("pin.progress.digits", "de", { filled: "1", total: 4 }));
        for (const digit of ["1", "1", "1"]) await tv.page.locator(`[data-focus="${digit}"]`).click();
        await tv.eventually(async () => (await tv.page.locator(".pin-status").innerText()) === text("pin.wrong", "de"), "German wrong-PIN line");
    });
});

test("in Arabic the PIN screen is mirrored: its pad reads from the right and Left steps toward the next column", async () => {
    await withPin("ar", async tv => {
        const screen = tv.page.locator('[data-screen="pin"]');
        assert.equal(await screen.getAttribute("lang"), "ar");
        assert.equal(await screen.getAttribute("dir"), "rtl");
        assert.equal(await tv.page.locator(".pin-status").innerText(), text("pin.prompt", "ar"));
        const lefts = await tv.page.evaluate(() => Object.fromEntries(["1", "2", "3"].map(key => [key, document.querySelector(`[data-focus="${key}"]`)?.getBoundingClientRect().left ?? Number.NaN])));
        assert.ok(lefts["1"]! > lefts["2"]! && lefts["2"]! > lefts["3"]!, `1 is rightmost: ${JSON.stringify(lefts)}`);
        await tv.page.locator('[data-focus="5"]').focus();
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "6", "Left goes to the key drawn on the left, 6");
    });
});

test("the sign-in screens follow the shown language once their text is on the catalog", async () => {
    const tv = await openTv(browser, { profiles: true, locale: "de-DE" });
    try {
        await tv.page.locator("section.signin-screen").first().waitFor();
        await tv.eventually(async () => await tv.page.locator("section.signin-screen").first().getAttribute("lang") === "de", "the address screen in German");
    } finally { await tv.page.context().close(); }
});

async function withAddProfile(locale: string, body: (tv: Tv) => Promise<void>, farmPictures = false): Promise<void> {
    const tv = await openTv(browser, { app: "application", locale });
    const catalog = new FakeCatalog();
    catalog.fileIds.set("movie:m0001", "42");
    tv.fake.catalog = catalog;
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const items = tv.fake.profiles.items;
        assert.ok(Array.isArray(items));
        const owner = items.find(item => typeof item === "object" && item !== null && (item as { id?: unknown }).id === "p-owner");
        assert.ok(owner !== undefined);
        // One profile with no PIN skips the picker, and the profile menu then offers Add Profile.
        tv.fake.profiles = { ...tv.fake.profiles, items: [owner], farm_avatars_supported: farmPictures };
        if (farmPictures) tv.fake.script("/profiles/avatar-catalog?locale=de", { status: 404 });
        await tv.page.fill("#signin-address", "silo.example.test");
        await tv.page.getByRole("button", { name: /^(Connect|Verbinden|اتصال)$/ }).click();
        await tv.page.locator('[data-screen="code"]').waitFor();
        tv.fake.approve([...tv.fake.devices.keys()].pop() ?? "");
        await tv.jump(5000);
        await tv.page.locator('[data-screen="approved"], [data-screen="notice"], [data-view="home"], [data-screen="remember-profile"]').first().waitFor();
        if (await tv.screen() === "approved") await tv.jump(1000);
        await tv.page.locator('[data-screen="notice"], [data-view="home"], [data-screen="remember-profile"]').first().waitFor();
        if (await tv.screen() === "notice") await tv.page.locator('[data-focus="continue"]').click();
        if (await tv.screen() === "remember-profile") await tv.page.locator('[data-focus="ask-every-launch"]').click();
        await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="add-profile"]').click();
        await tv.page.locator('[data-screen="profile-create"]').waitFor();
        await body(tv);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
}

test("Add Profile reads in German and carries lang=de", async () => {
    await withAddProfile("de-DE", async tv => {
        const screen = tv.page.locator('[data-screen="profile-create"]');
        assert.equal(await screen.getAttribute("lang"), "de");
        assert.equal(await tv.page.locator(".profile-create-title").innerText(), text("newProfile.title", "de"));
        assert.equal(await tv.page.locator(".profile-create-subtitle").innerText(), text("newProfile.pickLook", "de"));
        assert.deepEqual(await tv.page.locator(".profile-create-label").allTextContents(), [text("profiles.form.style", "de"), text("profiles.form.avatar", "de"), text("newProfile.name", "de"), text("newProfile.pin", "de")]);
        assert.deepEqual(await tv.page.locator(".profile-style-row [data-focus]").allInnerTexts(), ["identicon", "initials", "bottts", "funEmoji", "pixelArt"].map(style => text(`profiles.avatarStyle.${style}` as Parameters<typeof translate>[0], "de")));
        assert.equal(await tv.page.locator('[data-focus="create-submit"]').innerText(), text("newProfile.create", "de"));
        assert.equal(await tv.page.locator('[data-focus="create-header-cancel"]').innerText(), text("common.cancel", "de"));
        assert.equal(await tv.page.locator('[data-focus="create-cancel"]').count(), 0);
        assert.equal(await tv.page.locator("#create-profile-name").getAttribute("aria-label"), text("newProfile.namePlaceholder", "de"));
        assert.equal(await tv.page.locator("#create-profile-pin").getAttribute("aria-label"), text("newProfile.pinPlaceholder", "de"));
        assert.equal(await tv.page.locator('[data-focus="shuffle-avatars"]').innerText(), text("profiles.form.shuffleAvatars", "de"));
        assert.equal(await tv.page.locator('[data-focus="preset:0"]').getAttribute("aria-label") ?? await tv.page.locator('[data-focus="preset:0"]').innerText(), text("profiles.avatar.preset", "de", { seed: "1" }));
        assert.equal(await tv.page.locator('[data-focus="create-child"] .settings-row-title').innerText(), text("newProfile.child", "de"));
        assert.equal(await tv.page.locator('[data-focus="create-child"]').getAttribute("aria-checked"), "false");
        assert.equal(await tv.page.locator("#profile-create-child-detail").innerText(), text("newProfile.childDetail", "de"));
        await tv.page.locator('[data-focus="create-child"]').click();
        assert.equal(await tv.page.locator('[data-focus="create-child"] .settings-row-title').innerText(), text("newProfile.child", "de"));
        assert.equal(await tv.page.locator('[data-focus="create-child"]').getAttribute("aria-checked"), "true");
        assert.equal(await tv.page.locator('[data-focus="create-rating"] .settings-row-title').innerText(), text("newProfile.rating", "de"));
        assert.equal(await tv.page.locator('[data-focus="create-rating"] .settings-row-value').innerText(), text("newProfile.rating.pg", "de"));
        assert.equal(await tv.page.locator('[data-focus="create-libraries"] .settings-row-title').innerText(), text("newProfile.restrict", "de"));
        assert.equal(await tv.page.locator('[data-focus="create-libraries"]').getAttribute("aria-checked"), "true");
    });
});

test("Add Profile offers German built-in pictures on a farm server without a catalog", async () => {
    await withAddProfile("de-DE", async tv => {
        await tv.page.getByRole("button", { name: "Tiere", exact: true }).click();
        await tv.page.getByRole("button", { name: "Henne", exact: true }).click();
        assert.equal(await tv.page.locator(".profile-create-preview img").getAttribute("src"), "https://silo.example.test/profile-avatars/farm-hen.png");
        await tv.page.fill("#create-profile-name", "Anna");
        tv.fake.script("/profiles", { status: 409 });
        await tv.page.locator('[data-focus="create-submit"]').click();
        await tv.page.getByRole("alertdialog").waitFor();
        assert.deepEqual(tv.fake.paths().filter(p => p.includes("avatar-catalog")), ["GET /profiles/avatar-catalog?locale=de"]);
        assert.deepEqual(tv.fake.requests.filter(r => r.method === "POST" && r.path === "/profiles").map(r => r.body),
            [{ name: "Anna", avatar: "preset:farm-hen", is_child: false }]);
    }, true);
});

test("Arabic Profile pictures move left across eight columns and clamp to the short last row", async () => {
    await withAddProfile("ar", async tv => {
        await tv.page.locator(".profile-preset").first().waitFor();
        assert.equal(await tv.focused(), "category:animals");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "preset:0");
        for (let i = 1; i <= 7; i++) {
            await tv.page.keyboard.press("ArrowLeft");
            assert.equal(await tv.focused(), `preset:${i}`);
        }
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "preset:11");
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await tv.focused(), "preset:10");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "preset:2");
        await tv.page.keyboard.press("Enter");
        const tick = tv.page.locator(".profile-preset .settings-checkmark");
        assert.equal(await tick.evaluate(node => node.getBoundingClientRect().left - node.parentElement!.getBoundingClientRect().left), 0);
        assert.deepEqual(await tv.page.locator(".profile-preset").evaluateAll(nodes => [0, 7, 8].map(i => nodes[i]!.getBoundingClientRect().x)), [1206, 170, 1206]);
    }, true);
});

test("in Arabic Add Profile is mirrored: its form leads on the right and its labels are Arabic", async () => {
    await withAddProfile("ar", async tv => {
        const screen = tv.page.locator('[data-screen="profile-create"]');
        assert.equal(await screen.getAttribute("dir"), "rtl");
        assert.equal(await tv.page.locator(".profile-create-title").innerText(), text("newProfile.title", "ar"));
        const sides = await tv.page.evaluate(() => ({ preview: document.querySelector(".profile-create-preview")?.getBoundingClientRect().left ?? Number.NaN, controls: document.querySelector(".profile-create-controls")?.getBoundingClientRect().left ?? Number.NaN }));
        assert.ok(sides.preview > sides.controls, `the preview leads on the right: ${JSON.stringify(sides)}`);
        await tv.page.locator('[data-focus="create-child"]').click();
        const switchLayout = await tv.page.locator('[data-focus="create-child"]').evaluate(node => {
            const row = node.getBoundingClientRect();
            const indicator = node.querySelector<HTMLElement>(".settings-switch")!.getBoundingClientRect();
            const style = getComputedStyle(node);
            return { left: indicator.left, expected: row.left + Number.parseFloat(style.paddingLeft), right: indicator.right, rowLeft: row.left };
        });
        assert.ok(Math.abs(switchLayout.left - switchLayout.expected) < 1, `the Arabic switch leads the row: ${JSON.stringify(switchLayout)}`);
        await tv.page.locator('[data-focus="create-rating"]').click();
        const picker = tv.page.locator('[data-screen="profile-create:picker"]');
        assert.equal(await picker.getAttribute("dir"), "rtl");
        assert.equal(await picker.getByRole("dialog").getAttribute("aria-label"), text("newProfile.rating", "ar"));
        assert.equal(await tv.focused(), "rating:PG");
        const current = picker.getByRole("radio", { checked: true });
        assert.equal(await current.innerText(), text("newProfile.rating.pg", "ar"));
        assert.equal(await current.evaluate(node => {
            const check = node.querySelector(".settings-checkmark")!.getBoundingClientRect();
            return check.right < node.getBoundingClientRect().left + node.getBoundingClientRect().width / 2;
        }), true, "the current option has its checkmark on the left");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "create-rating");
    });
});

/** Opens the PIN screen with the device's German file held back, so the screen first draws in English. */
async function withHeldCatalog(body: (tv: Tv, land: () => Promise<void>) => Promise<void>): Promise<void> {
    const tv = await openTv(browser, {
        profiles: true, styles: "application", locale: "de-DE",
        // The page appends the language's script itself; hold that one until the test lands it.
        prepare: async page => { await page.addInitScript(() => {
            const original = Element.prototype.append;
            const waiting: (() => void)[] = [];
            Reflect.set(window, "landCatalog", () => { for (const release of waiting.splice(0)) release(); });
            Element.prototype.append = function (this: Element, ...nodes: (Node | string)[]): void {
                const held = nodes.find(node => node instanceof HTMLScriptElement && node.src.endsWith("/catalog/de.js"));
                if (held === undefined) { original.apply(this, nodes); return; }
                waiting.push(() => original.apply(this, nodes));
            };
        }); },
    });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await openPin(tv);
        await body(tv, async () => { await tv.page.evaluate(() => { (Reflect.get(window, "landCatalog") as () => void)(); }); await tv.page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300))); });
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
}

test("a catalog that lands while the PIN screen is up redraws its prompt, Cancel and lang in German", async () => {
    await withHeldCatalog(async (tv, land) => {
        assert.equal(await tv.page.locator(".pin-status").innerText(), "Enter your PIN");
        assert.equal(await tv.page.locator('[data-screen="pin"]').getAttribute("lang"), "en");
        await land();
        await tv.eventually(async () => (await tv.page.locator(".pin-status").innerText()) === text("pin.prompt", "de"), "German prompt");
        assert.equal(await tv.page.locator(".pin-cancel").innerText(), text("common.cancel", "de"));
        assert.equal(await tv.page.locator('[data-screen="pin"]').getAttribute("lang"), "de");
    });
});

test("a catalog that lands while Select is held on the PIN pad waits for the release", async () => {
    await withHeldCatalog(async (tv, land) => {
        await tv.page.locator('[data-focus="5"]').focus();
        await tv.page.keyboard.down("Enter");
        await land();
        assert.equal(await tv.page.locator(".pin-status").innerText(), "Enter your PIN", "the held key is not replaced");
        await tv.page.keyboard.up("Enter");
        await tv.eventually(async () => (await tv.page.locator(".pin-status").innerText()) === text("pin.prompt", "de"), "German prompt after release");
    });
});

for (const exit of ["the Cancel button", "the Back key", "the right PIN"] as const) {
    test(`a PIN screen left by ${exit} stops listening for catalogs`, async () => {
        await withHeldCatalog(async (tv, land) => {
            // Keep the left screen's Cancel button: a screen still subscribed would rewrite its text when the catalog lands.
            await tv.page.evaluate(() => { Reflect.set(window, "leftCancel", document.querySelector(".pin-cancel")); });
            if (exit === "the Cancel button") await tv.page.locator(".pin-cancel").click();
            else if (exit === "the Back key") await tv.remote(10009);
            else for (const digit of "2468") await tv.page.locator(`[data-focus="${digit}"]`).click();
            await tv.eventually(async () => await tv.page.locator('[data-screen="pin"]').count() === 0, "the PIN screen left");
            await land();
            assert.equal(await tv.page.evaluate(() => (Reflect.get(window, "leftCancel") as HTMLElement).textContent), "Cancel", "the left screen was not redrawn");
        });
    });
}

test("Add Profile holds a late language file while editing the name and translates once focus leaves", async () => {
    await withHeldCatalog(async (tv, land) => {
        await tv.remote(10009);
        await tv.page.locator('[data-screen="profiles"]').waitFor();
        await tv.page.locator('[data-focus="add-profile"]').click();
        await tv.page.locator('[data-screen="profile-create"]').waitFor();
        await tv.page.locator('[data-focus="preset:0"]').waitFor();
        assert.equal(await tv.focused(), "category:animals");
        await tv.page.locator("#create-profile-name").focus();
        await tv.page.locator("#create-profile-name").fill("Kid");
        const name = await tv.page.locator("#create-profile-name").elementHandle();
        assert.ok(name !== null);
        await land();
        assert.equal(await name.evaluate(element => element.isConnected), true);
        assert.equal(await tv.focused(), "create-name");
        assert.equal(await tv.page.locator('[data-focus="create-submit"]').textContent(), "Create Profile");
        await tv.page.locator('[data-focus="create-child"]').focus();
        await tv.page.getByRole("button", { name: "Profil erstellen", exact: true }).waitFor();
        assert.equal(await tv.page.locator("#create-profile-name").inputValue(), "Kid");
        assert.equal(await tv.focused(), "create-child");
    });
});

test("a late language file does not replace the profile creation error screen", async () => {
    await withHeldCatalog(async (tv, land) => {
        await tv.remote(10009);
        await tv.page.locator('[data-screen="profiles"]').waitFor();
        tv.fake.catalog = { route: (method, path) => method === "POST" && path === "/profiles" ? { status: 503 } : undefined };
        await tv.page.locator('[data-focus="add-profile"]').click();
        await tv.page.locator('[data-screen="profile-create"]').waitFor();
        await tv.page.locator("#create-profile-name").fill("Kid");
        await tv.page.locator('[data-focus="create-submit"]').click();
        await tv.page.locator('[data-screen="profile-create-error"]').waitFor();
        await land();
        assert.equal(await tv.screen(), "profile-create-error");
        assert.equal(await tv.page.locator(".signin-title").textContent(), "Profile could not be created");
        assert.equal(await tv.page.locator('[data-focus="creation-back"]').textContent(), "Choose profile");
        assert.equal(await tv.focused(), "creation-back");
    });
});
