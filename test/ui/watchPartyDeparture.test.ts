import assert from "node:assert/strict";
import { after, test } from "node:test";
import { APP_LANGUAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { fixture } from "../native/support/fakeSilo.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { FakeWatchParty } from "../native/support/fakeWatchParty.ts";
import { signIn } from "./support/accounts.ts";
import { ageEngine } from "./support/ageEngine.ts";
import { openTv, pauseTvClock, suiteBrowser, type Tv } from "./support/tv.ts";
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

const select = (tv: Tv) => tv.page.keyboard.press("Enter");
const tunes = (tv: Tv) => tv.fake.requests.filter(r => r.path.endsWith("/tune")).map(r => r.path);
const guide = fixture("tv_guide_page");
const station = (guide.items as { channel: object; cells: object[] }[])[0]!;
const end = "2026-01-03T00:00:00.000Z";
async function liveParty(tv: Tv, language: string) {
    tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live", "scheduled"] } });
    tv.fake.extraRoutes.push((_, path) => {
        if (path.startsWith("/tv/guide?")) return { status: 200, body: {
            ...guide, end, page: { has_more: false }, position: { offset: 0, total: 1 },
            items: [{ channel: { ...station.channel, mode: "live" }, cells: [station.cells[0], { ...station.cells[1], end_at: end }] }],
        } };
        if (path.startsWith("/tv/on-now?")) return { status: 200, body: fixture("tv_on_now") };
        return undefined;
    });
    const party = await join(tv, language);
    await pauseTvClock(tv);
    await button(tv, "live").focus();
    await select(tv);
    await tv.eventually(async () => await tv.focused() === "channel:ch-000", "Guide");
    return party;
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
            for (const back of [false, true]) {
                await select(tv);
                assert.equal(await alert.isVisible(), true);
                assert.equal(await saved(tv), "true");
                checkParty(party, false);
                assert.match(await alert.innerText(), rtl ? /لبقية المشاركين/ : /The party continues for everyone else\./);
                assert.equal(await tv.focused(), "cancel-leave");
                if (back) await tv.remote(10009);
                else await select(tv);
                assert.equal(await tv.focused(), "experimental-watchParty");
                assert.equal(await row.getAttribute("aria-checked"), "true");
                checkParty(party, false);
            }
            await select(tv);
            await tv.remote(rtl ? 37 : 39);
            assert.equal(await tv.focused(), "confirm-leave");
            await tv.remote(rtl ? 39 : 37);
            await tv.page.keyboard.down("Enter");
            party.role = "host";
            party.snapshot();
            await alert.getByText(rtl ? /خلال دقيقتين/ : /in two minutes unless you turn on Watch Party and rejoin/).waitFor();
            assert.equal(await tv.focused(), "cancel-leave");
            await tv.page.keyboard.up("Enter");
            await alert.waitFor({ state: "hidden" }); // A redraw would have dropped the held Select.
            checkParty(party, false);
            await select(tv);
            party.push({ type: "room_closed", reason: "ended" });
            await alert.waitFor({ state: "hidden" });
            assert.equal(await tv.focused(), "experimental-watchParty");
            assert.equal(await saved(tv), "true");
            assert.equal(await row.getAttribute("aria-checked"), "true");
            await tv.eventually(async () => party.sockets[0]?.closed === true, "room ended");
            checkParty(party, true);
        } finally { await tv.page.context().close(); }
    });

    test(`Guide and On Now ask before tuning, restore focus and leave once on confirmation (${version})`, async () => {
        const tv = await openTv(browser, { packaged: true, time: Date.parse(String(guide.server_time)), ...legacy && { prepare: ageEngine } });
        try {
            const party = await liveParty(tv, language);
            const alert = tv.page.getByRole("alertdialog");
            const cancel = async (back: boolean, ask = () => select(tv)) => {
                const from = await tv.focused();
                await ask();
                assert.equal(await alert.isVisible(), true);
                assert.match(await alert.innerText(), rtl ? /ستغادر Watch Party وتشغّل/ : /You'll leave the party and play this on your own\./);
                assert.equal(await tv.focused(), "cancel-channel");
                if (back) await tv.remote(10009);
                else await select(tv);
                assert.equal(await tv.focused(), from);
                assert.deepEqual(tunes(tv), []);
                checkParty(party, false);
            };
            await cancel(false);
            await tv.page.keyboard.down("Enter");
            await tv.jump(700);
            await tv.page.keyboard.up("Enter");
            assert.equal(await tv.focused(), "details");
            await select(tv);
            assert.equal(await tv.focused(), "watch");
            await cancel(false);
            await tv.remote(10009);
            await tv.remote(rtl ? 37 : 39);
            assert.match(await tv.focused() ?? "", /^program:ch-000:/);
            await cancel(true);
            await cancel(true, () => tv.remote(10252));
            await button(tv, "onNow").click();
            await tv.eventually(async () => await tv.focused() === "channel:ch-000", "On Now");
            await tv.remote(rtl ? 37 : 39);
            assert.equal(await tv.focused(), "channel:ch-001");
            await cancel(false);
            await select(tv);
            party.role = "host";
            party.snapshot();
            await alert.getByText(rtl ? /بعد دقيقتين/ : /two minutes after you leave, unless you rejoin/).waitFor();
            await tv.remote(rtl ? 37 : 39);
            assert.equal(await tv.focused(), "leave-and-play");
            const [cancelBox, leaveBox] = [await button(tv, "cancel-channel").boundingBox(), await button(tv, "leave-and-play").boundingBox()];
            assert.ok(cancelBox && leaveBox && cancelBox.y === leaveBox.y && (rtl ? leaveBox.x < cancelBox.x : cancelBox.x < leaveBox.x), "one row, Cancel first");
            assert.equal(cancelBox.height, leaveBox.height);
            assert.deepEqual(tunes(tv), []);
            const path = "/tv/channels/ch-001/tune";
            tv.fake.script(path, { status: 200, body: fixture("tv_tune_unavailable") });
            await select(tv);
            await tv.eventually(async () => tunes(tv).length > 0 && party.sockets[0]?.closed === true, "left and tuned");
            assert.deepEqual(tunes(tv), [path]);
            checkParty(party, true);
            assert.equal(await saved(tv), "true");
        } finally { await tv.page.context().close(); }
    });
}

test("an ended party cancels a live search choice without starting the channel", async () => {
    const tv = await openTv(browser, { packaged: true, time: Date.parse(String(guide.server_time)) });
    try {
        const party = await liveParty(tv, "en");
        await button(tv, "search-live").click();
        await tv.page.locator(".live-search-input").fill("show");
        await tv.jump(260);
        await button(tv, "channel:ch-000").focus();
        await select(tv);
        const alert = tv.page.getByRole("alertdialog", { name: "Leave the Watch Party to play this?" });
        assert.equal(await alert.isVisible(), true);
        await tv.remote(39);
        await tv.page.keyboard.down("Enter");
        party.push({ type: "room_closed", reason: "ended" });
        await alert.waitFor({ state: "hidden" });
        await tv.page.keyboard.up("Enter");
        assert.equal(await tv.focused(), "channel:ch-000");
        assert.deepEqual(tunes(tv), []);
        await tv.eventually(async () => party.sockets[0]?.closed === true, "room ended");
        checkParty(party, true);
        await select(tv);
        await tv.eventually(async () => tunes(tv).length === 1, "no question outside a party");
        assert.deepEqual(tunes(tv), ["/tv/channels/ch-000/tune"]);
    } finally { await tv.page.context().close(); }
});

test("the channel question closes when the room starts playing", async () => {
    const tv = await openTv(browser, { packaged: true, time: Date.parse(String(guide.server_time)) });
    try {
        const party = await liveParty(tv, "en");
        await select(tv);
        const alert = tv.page.getByRole("alertdialog", { name: "Leave the Watch Party to play this?" });
        assert.equal(await alert.isVisible(), true);
        party.selectedContentId = "movie:m0004";
        party.selectedFileId = "101";
        party.phase = "playing";
        party.snapshot();
        await alert.waitFor({ state: "hidden" });
        assert.deepEqual(tunes(tv), []);
        assert.equal(party.sockets[0]?.closed, false);
    } finally { await tv.page.context().close(); }
});

test("Confirm cannot leave for a channel after the room has chosen a different title", async () => {
    const tv = await openTv(browser, { packaged: true, time: Date.parse(String(guide.server_time)) });
    try {
        const party = await liveParty(tv, "en");
        await select(tv);
        party.selectedContentId = "movie:m0004";
        party.role = "host";
        party.snapshot();
        await tv.page.getByRole("alertdialog").getByText(/two minutes after you leave/).waitFor();
        await tv.remote(39);
        await select(tv);
        assert.equal(await tv.focused(), "channel:ch-000");
        assert.deepEqual(tunes(tv), []);
        checkParty(party, false);
    } finally { await tv.page.context().close(); }
});

test("the Support & About live test also asks before taking over a party", async () => {
    const tv = await openTv(browser, { packaged: true });
    try {
        const party = await join(tv, "en");
        await button(tv, "profiles").click();
        await button(tv, "settings").click();
        await button(tv, "supportAbout").click();
        await button(tv, "send-diagnostics").focus();
        await tv.remote(10252);
        assert.equal(await tv.page.getByRole("alertdialog").isVisible(), true);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "send-diagnostics");
        assert.deepEqual(tv.fake.requests.filter(r => r.path.startsWith("/tv/")).map(r => r.path), ["/tv/capabilities"]);
        checkParty(party, false);
        await tv.remote(10252);
        await tv.remote(39);
        assert.equal(await tv.focused(), "leave-and-play");
        await select(tv);
        await tv.page.locator(".live-test").waitFor();
        await tv.eventually(async () => party.sockets[0]?.closed === true, "left the party");
        assert.equal(await tv.page.getByRole("alertdialog").count(), 0);
        checkParty(party, true);
    } finally { await tv.page.context().close(); }
});
