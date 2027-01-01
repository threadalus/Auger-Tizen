import assert from "node:assert/strict";
import { after, test } from "node:test";
import { APP_LANGUAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { FakeWatchParty } from "../native/support/fakeWatchParty.ts";
import { signIn } from "./support/accounts.ts";
import { ageEngine } from "./support/ageEngine.ts";
import { openTv, suiteBrowser, type Tv } from "./support/tv.ts";
import { button, openHub } from "./support/watchParty.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const saved = (tv: Tv) => tv.page.evaluate(() => localStorage.getItem("silo.experimental.watchParty"));

async function join(tv: Tv, language: string) {
    const party = new FakeWatchParty();
    party.role = "guest";
    tv.fake.catalog = party;
    await tv.page.routeWebSocket(/\/watch-together\/rooms\/[^/]+\/ws$/, route => party.acceptSocket(route, route.protocols()));
    const settings = new FakeSettings(tv.fake);
    settings.revision = 33;
    settings.profile().set(APP_LANGUAGE_KEY, language);
    await tv.page.evaluate(() => localStorage.setItem("silo.experimental.watchParty", "true"));
    await signIn(tv);
    await openHub(tv);
    await button(tv, "code").fill(party.code);
    await button(tv, "join").click();
    await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
    await tv.eventually(async () => party.sockets.length === 1, "joined");
    await tv.remote(10009);
    await tv.page.locator('.browse[data-view="home"]').waitFor();
    return party;
}

test("a guest can read the full Spanish Settings action and leave before closing Settings", async () => {
    const tv = await openTv(browser, { packaged: true });
    try {
        const party = await join(tv, "es");
        await button(tv, "profiles").click();
        await button(tv, "settings").click();
        await button(tv, "experimental-watchParty").click();
        const leave = button(tv, "confirm-leave");
        assert.equal(await leave.innerText(), "Salir de la Watch Party");
        assert.ok(await leave.evaluate(node => node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth), "the whole action fits inside the button");
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => party.sockets[0]?.closed === true, "guest left");
        assert.equal(await saved(tv), "false");
        assert.equal(await tv.focused(), "experimental-watchParty");
        checkParty(party, true);
    } finally { await tv.page.context().close(); }
});

function checkParty(party: FakeWatchParty, left: boolean) {
    assert.deepEqual(party.sockets.map(socket => socket.closed), [left]);
    assert.deepEqual(party.closedRooms, []);
    assert.equal(party.roomReads.length, 1);
    assert.equal(party.ticketTokens.length, 1);
}

for (const legacy of [false, true]) for (const language of ["en", "ar"]) {
    const rtl = language === "ar";
    const version = (legacy ? "legacy " : "modern ") + language;
    test(`Settings asks before leaving, follows host changes and dismisses if the party ends (${version})`, async () => {
        const tv = await openTv(browser, { packaged: true, ...legacy && { prepare: ageEngine } });
        try {
            const party = await join(tv, language);
            await button(tv, "profiles").click();
            await button(tv, "settings").click();
            const row = button(tv, "experimental-watchParty");
            await row.focus();
            const alert = tv.page.getByRole("alertdialog");
            for (const cancel of [13, 10009]) {
                await tv.page.keyboard.press("Enter");
                assert.equal(await alert.isVisible(), true);
                assert.equal(await saved(tv), "true");
                checkParty(party, false);
                assert.match(await alert.innerText(), rtl ? /لبقية المشاركين/ : /The party continues for everyone else\./);
                assert.equal(await tv.focused(), "cancel-leave");
                if (cancel === 13) await tv.page.keyboard.press("Enter");
                else await tv.remote(cancel);
                assert.equal(await tv.focused(), "experimental-watchParty");
                assert.equal(await row.getAttribute("aria-checked"), "true");
                checkParty(party, false);
            }
            await tv.page.keyboard.press("Enter");
            await tv.remote(rtl ? 37 : 39);
            assert.equal(await tv.focused(), "confirm-leave");
            party.role = "host";
            party.snapshot();
            await alert.getByText(rtl ? /خلال دقيقتين/ : /in two minutes unless you turn on Watch Party and rejoin/).waitFor();
            assert.equal(await tv.focused(), "confirm-leave");
            party.push({ type: "room_closed", reason: "ended" });
            await alert.waitFor({ state: "hidden" });
            assert.equal(await tv.focused(), "experimental-watchParty");
            assert.equal(await saved(tv), "true");
            assert.equal(await row.getAttribute("aria-checked"), "true");
            await tv.eventually(async () => party.sockets[0]?.closed === true, "room ended");
            checkParty(party, true);
        } finally { await tv.page.context().close(); }
    });
}
