import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { FakeWatchParty } from "../native/support/fakeWatchParty.ts";
import { problem } from "../native/support/fakeSilo.ts";
import { afterPaint, suiteBrowser, openTv, type Tv } from "./support/tv.ts";
import { button, menuTitles, openHub, pressDisabled, start } from "./support/watchParty.ts";

// Requests and Watch Party each come from their own read, so list the menu once Requests is in and the answers have landed and painted.
async function settledMenu(tv: Tv): Promise<string[]> {
    await tv.eventually(async () => (await menuTitles(tv)).includes("Requests"), "Requests offered");
    await tv.eventually(async () => tv.pendingReplies === 0, "the capability answers landed");
    await afterPaint(tv);
    return await menuTitles(tv);
}

const browser = suiteBrowser();
after(async () => { await browser.close(); });

async function leaveSettings(tv: Tv): Promise<void> {
    for (let step = 0; step < 4 && !(await tv.page.locator('.browse[data-view="home"]').isVisible()); step++) await tv.remote(10009);
    await tv.page.locator('.browse[data-view="home"]').waitFor();
}
async function openGeneralSettings(tv: Tv): Promise<void> {
    await button(tv, "profiles").click();
    await button(tv, "settings").click();
    await tv.page.locator('[data-focus="experimental-watchParty"]').waitFor();
}

test("the profile menu hides Watch Party until the device turns it on", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, new FakeWatchParty(), false);
        assert.deepEqual(await settledMenu(tv), ["History", "Requests", "Settings", "Switch Profile", "Sign Out"]);
    } finally { await tv.page.context().close(); }
});

test("with the toggle on and the server allowing it, Watch Party sits after Requests in the profile menu", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "Watch Party offered");
        assert.deepEqual(await settledMenu(tv), ["History", "Requests", "Watch Party", "Settings", "Switch Profile", "Sign Out"]);
        assert.deepEqual([...new Set(fake.capabilityReads)].sort(), ["playback", "watch-together"]);
    } finally { await tv.page.context().close(); }
});

test("the Watch Party row draws Apple's person.3 at its 20 pt semibold ink, overrunning the 30 by 20 box", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "Watch Party offered");
        const icon = await tv.page.locator('.skyline-selector [data-focus="watch-party"] svg').evaluate(svg => {
            for (const animation of document.getAnimations()) animation.finish();
            const box = svg.getBoundingClientRect();
            const ink = (svg as SVGSVGElement).getBBox();
            const scale = box.height / 24;
            return { box: [box.width, box.height], ink: [Math.round(ink.width * scale * 10) / 10, Math.round(ink.height * scale * 10) / 10] };
        });
        assert.deepEqual(icon.box, [30, 20]);
        // AppKit ink of person.3 at 20 pt semibold (TVTopMenuBar.swift:1195 at silo-apple 5780c84).
        const apple = [38.9, 17.8];
        assert.ok(Math.abs((icon.ink[0] ?? 0) - apple[0]!) <= 1 && Math.abs((icon.ink[1] ?? 0) - apple[1]!) <= 1, `ink ${icon.ink.join("×")} against Apple's ${apple.join("×")}`);
    } finally { await tv.page.context().close(); }
});

test("the entry stays hidden unless the server gate, the room socket and both playback features all hold", async () => {
    const cases: [string, (fake: FakeWatchParty) => void][] = [
        ["state disabled", fake => { fake.state = "disabled"; }],
        ["not allowed", fake => { fake.allowed = false; }],
        ["no room socket protocol", fake => { fake.socketProtocol = undefined; }],
        ["no connection replacement", fake => { fake.connectionReplaced = false; }],
        ["no coordinator feature", fake => { fake.playbackFeatures = ["fixed_media_file_v1"]; }],
        ["no fixed-file feature", fake => { fake.playbackFeatures = ["watch_party_coordinator_v1"]; }],
    ];
    for (const [name, change] of cases) {
        const tv = await openTv(browser, { app: "browse" });
        try {
            const fake = new FakeWatchParty(); change(fake);
            await start(tv, fake);
            await tv.eventually(async () => fake.capabilityReads.length >= 2, `${name}: probed`);
            await tv.jump(100);
            assert.deepEqual(await settledMenu(tv), ["History", "Requests", "Settings", "Switch Profile", "Sign Out"], name);
        } finally { await tv.page.context().close(); }
    }
});

test("Settings > General includes FEATURES and a Watch Party row that is Off by default and turns the entry on", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, new FakeWatchParty(), false);
        await openGeneralSettings(tv);
        await tv.page.locator('[data-focus="performance-mode"]:not([aria-disabled])').waitFor();
        const headers = await tv.page.locator(".settings-section-header").allTextContents();
        assert.deepEqual(headers.slice(-2), ["FEATURES", "PERFORMANCE"]);
        const row = tv.page.getByRole("switch", { name: "Watch Party", exact: true });
        assert.equal(await row.getAttribute("aria-checked"), "false");
        await row.focus();
        assert.equal(await row.locator(".settings-switch").evaluate(node => getComputedStyle(node).backgroundColor), "rgba(0, 0, 0, 0.26)");
        await row.click();
        assert.equal(await row.getAttribute("aria-checked"), "true");
        assert.equal(await row.locator(".settings-switch").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(48, 209, 88)");
        assert.equal(await tv.focused(), "experimental-watchParty", "focus stays on the toggled row");
        await leaveSettings(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry appears after the toggle");
    } finally { await tv.page.context().close(); }
});

test("turning the toggle off removes the entry again", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await tv.page.keyboard.press("Escape");
        await openGeneralSettings(tv);
        const row = tv.page.getByRole("switch", { name: "Watch Party", exact: true });
        assert.equal(await row.getAttribute("aria-checked"), "true");
        await row.click();
        assert.equal(await row.getAttribute("aria-checked"), "false");
        await leaveSettings(tv);
        assert.ok(!(await menuTitles(tv)).includes("Watch Party"));
    } finally { await tv.page.context().close(); }
});

test("turning Watch Party off in Settings after dismissing an active lobby closes the room socket and does not restore the room (#783)", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await button(tv, "create").click();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        await tv.eventually(async () => fake.sockets.length === 1, "room socket opens");
        await tv.remote(10009);
        await tv.page.locator('.browse[data-view="home"]').waitFor();
        assert.equal(fake.sockets[0]?.closed, false, "lobby dismiss keeps socket alive");
        await openGeneralSettings(tv);
        const row = tv.page.getByRole("switch", { name: "Watch Party", exact: true });
        await row.click();
        const alert = tv.page.getByRole("alertdialog", { name: "Leave party" });
        assert.equal(await alert.isVisible(), true);
        assert.match(await alert.innerText(), /You're the host\. .*The party ends for everyone in two minutes unless you turn on Watch Party and rejoin\./);
        assert.equal(fake.sockets[0]?.closed, false);
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => fake.sockets[0]?.closed === true, "this viewer leaves before Settings closes");
        assert.equal(await tv.focused(), "experimental-watchParty");
        assert.deepEqual(fake.closedRooms, []);
        assert.equal(await row.getAttribute("aria-checked"), "false");
        await leaveSettings(tv);
        await tv.eventually(async () => fake.sockets[0]?.closed === true, "disabling Watch Party closes the active room socket");
        assert.equal(fake.sockets.length, 1);
        assert.deepEqual(fake.closedRooms, []);
        await openGeneralSettings(tv);
        await tv.page.getByRole("switch", { name: "Watch Party", exact: true }).click();
        await leaveSettings(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "re-enabling offers Watch Party, not Return to Watch Party");
        assert.ok(!(await menuTitles(tv)).includes("Return to Watch Party"));
    } finally { await tv.page.context().close(); }
});

test("the hub is a full-screen page with no top bar, Apple's copy, Host and Join sections, and focus on Start a party", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        // Apple pushes the hub (navigateFromBar(.watchParty)), and TVMainTabView draws its bar only while the stack is empty.
        assert.equal(await tv.page.locator(".browse-nav").count(), 0, "no top bar over the hub");
        assert.equal(await tv.page.locator(".watch-party-title").textContent(), "Watch something\ntogether");
        assert.equal(await tv.page.locator(".watch-party-body").textContent(), "Pick a title, share the code, and everyone's playback stays in step.");
        assert.deepEqual(await tv.page.locator(".watch-party-eyebrow").allTextContents(), ["Watch Party", "Host", "Join"]);
        assert.equal(await button(tv, "create").textContent(), "Start a party");
        assert.equal(await button(tv, "vote").textContent(), "Start a party and let everyone vote");
        assert.equal(await button(tv, "join").textContent(), "Join party");
        assert.equal(await tv.page.locator('[data-focus="code"]').getAttribute("placeholder"), "Party code or invite link");
        assert.equal(await tv.focused(), "create");
        assert.equal(await tv.page.locator(".watch-party-banner").count(), 0);
        assert.equal(await button(tv, "retry").count(), 0, "Check again shows only when the server cannot host a party");
    } finally { await tv.page.context().close(); }
});

test("remote order walks Start a party, vote and the code field, reaches Join party once a code is typed, and Up from the first row stays put", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        const seen: string[] = [];
        for (let step = 0; step < 3; step++) { await tv.remote(40); seen.push(await tv.focused() ?? ""); }
        assert.deepEqual(seen, ["vote", "code", "code"], "the disabled Join party takes no focus");
        await tv.page.locator('[data-focus="code"]').fill("K7M2QX");
        await tv.remote(40);
        assert.equal(await tv.focused(), "join", "Join party takes focus once a code is typed");
        await tv.remote(38); await tv.remote(38); await tv.remote(38);
        assert.equal(await tv.focused(), "create");
        await tv.remote(38);
        assert.equal(await tv.focused(), "create", "with no bar above, Up from the first row keeps focus on it");
        await tv.remote(10009);
        await tv.page.locator('.browse[data-view="home"]').waitFor();
        assert.equal(await tv.focused(), "home", "Back returns to the tab it opened over, with focus on the bar (barOwnsFocusOnPopToRoot)");
    } finally { await tv.page.context().close(); }
});

test("Back on the code field leaves the hub for the tab it opened over", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await tv.remote(40); await tv.remote(40);
        assert.equal(await tv.focused(), "code");
        await tv.remote(10009);
        await tv.page.locator('.browse[data-view="home"]').waitFor();
        assert.equal(await tv.focused(), "home");
    } finally { await tv.page.context().close(); }
});

test("the code field keeps the Samsung keyboard and takes Apple's tvOS text field look: no box at rest, a light capsule when focused, the hint at the start", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        const look = () => tv.page.evaluate(() => {
            const field = document.querySelector<HTMLInputElement>('[data-focus="code"]');
            if (field === null) throw new Error("no code field");
            const own = getComputedStyle(field), hint = getComputedStyle(field, "::placeholder"), box = field.getBoundingClientRect();
            return { focused: document.activeElement === field, type: field.type, tag: field.tagName, align: own.textAlign, background: own.backgroundColor, shadow: own.boxShadow, border: own.borderTopWidth, radius: own.borderTopLeftRadius, padding: own.paddingLeft, color: own.color, hint: hint.color, left: box.left, width: box.width, height: box.height };
        });
        const rest = await look();
        assert.equal(rest.tag, "INPUT", "text entry stays the platform input, so the Samsung keyboard opens");
        assert.equal(rest.type, "text");
        assert.equal(rest.align, "left", "the hint sits at the start, 30 px in, as Apple TV shows it");
        assert.equal(rest.padding, "30px");
        assert.equal(rest.background, "rgba(0, 0, 0, 0)", "no filled box at rest");
        assert.equal(rest.shadow, "none");
        assert.equal(rest.border, "0px");
        assert.equal(rest.hint, "rgba(255, 255, 255, 0.32)", "dim hint, measured from the Apple TV capture");
        // Apple TV's field frame, from its accessibility hierarchy: 648 by 73, reaching 4 px past the 640 column on each side.
        assert.deepEqual([rest.left, rest.width, rest.height], [1136, 648, 73]);
        await tv.remote(40); await tv.remote(40);
        assert.equal(await tv.focused(), "code");
        const lit = await look();
        assert.equal(lit.focused, true);
        assert.equal(lit.background, "rgb(231, 231, 231)", "Apple TV's focused field is a light grey capsule");
        assert.equal(lit.radius, "36.5px", "a capsule, half the 73 px height");
        assert.equal(lit.shadow, "none", "no shadow on Apple TV");
        assert.equal(lit.color, "rgb(0, 0, 0)");
        assert.equal(lit.hint, "rgb(179, 179, 185)");
        assert.equal(lit.align, "left");
    } finally { await tv.page.context().close(); }
});

test("the hub's content runs 140 to 1780 px, as on Apple TV: the 88 pt page inset plus the 52 px of a pushed route's safe area", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        const edges = await tv.page.evaluate(() => {
            const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
            return { intro: box(".watch-party-intro")?.left, actions: box(".watch-party-actions")?.left, actionsRight: box(".watch-party-actions")?.right, actionsWidth: box(".watch-party-actions")?.width };
        });
        assert.deepEqual(edges, { intro: 140, actions: 1140, actionsRight: 1780, actionsWidth: 640 });
    } finally { await tv.page.context().close(); }
});

test("Done on the code field moves focus to Join party", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await tv.page.locator('[data-focus="code"]').focus();
        await tv.remote(65376);
        assert.equal(await tv.focused(), "code", "Done with no code has nowhere to go");
        await tv.page.locator('[data-focus="code"]').fill("K7M2QX");
        await tv.remote(65376);
        assert.equal(await tv.focused(), "join");
    } finally { await tv.page.context().close(); }
});

test("Join party is disabled until a code is typed", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        assert.equal(await button(tv, "join").getAttribute("aria-disabled"), "true");
        await pressDisabled(tv, "join");
        assert.deepEqual(fake.joined, [], "a disabled Join party sends nothing");
        await tv.page.locator('[data-focus="code"]').fill("  k7m2qx ");
        assert.equal(await button(tv, "join").getAttribute("aria-disabled"), "false");
        await tv.page.locator('[data-focus="code"]').fill("   ");
        assert.equal(await button(tv, "join").getAttribute("aria-disabled"), "true");
    } finally { await tv.page.context().close(); }
});

test("Start a party creates a host-pick room and shows the code and members the create answered with", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await button(tv, "create").click();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        assert.equal(fake.createdRooms.length, 1);
        assert.equal(fake.createdRooms[0]?.selection_mode, "host_pick");
        assert.match(String(fake.createdRooms[0]?.room_id), /^[0-9a-f-]{36}$/);
        assert.equal(await tv.page.locator(".watch-party-code").textContent(), "K7M2QX");
        assert.deepEqual(await tv.page.locator(".watch-party-seat:not(.watch-party-seat-invite) .watch-party-seat-name").allTextContents(), ["Owner", "Sam"]);
        assert.deepEqual(await tv.page.locator(".watch-party-seat-detail").allTextContents(), ["Host · You", "not ready"]);
        assert.equal(await tv.page.locator(".watch-party-presence").textContent(), "1 of 2 ready");
        // Back from the lobby dismisses the Watch Party screen without leaving the room (#783).
        await tv.eventually(async () => fake.sockets.length === 1, "the room socket opens");
        await tv.remote(10009);
        await tv.page.locator('.browse[data-view="home"]').waitFor();
        assert.equal(fake.sockets[0]?.closed, false, "Back from the lobby keeps the room socket open");
        assert.deepEqual(fake.closedRooms, []);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Return to Watch Party"), "top bar shows Return to Watch Party while in a room");
        await button(tv, "watch-party").click();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        assert.equal(await tv.page.locator(".watch-party-code").textContent(), "K7M2QX");
        // Leaving happens only through Party Options -> Leave party.
        await button(tv, "options").click();
        await tv.page.locator('.browse[data-view="watchParty:options"]').waitFor();
        await button(tv, "leave").click();
        await tv.page.locator('.browse[data-view="watchParty:hub"]').waitFor();
        assert.equal(await tv.focused(), "rejoin", "Leave party remembers the recent room and focuses Rejoin on the entry");
        assert.equal(await button(tv, "rejoin").textContent(), "Rejoin recent party");
        await tv.eventually(async () => fake.sockets[0]?.closed === true, "Leave party closes the room socket");
        assert.deepEqual(fake.closedRooms, [], "Leave party does not end the room; only End party ends it");
        // Rejoining from the entry re-enters the remembered room by its code (#783).
        await button(tv, "rejoin").click();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        assert.deepEqual(fake.joined, ["K7M2QX"]);
        await button(tv, "options").click();
        await tv.page.locator('.browse[data-view="watchParty:options"]').waitFor();
        await button(tv, "leave").click();
        await tv.page.locator('.browse[data-view="watchParty:hub"]').waitFor();
        await tv.remote(10009);
        await tv.page.locator('.browse[data-view="home"]').waitFor();
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "top bar returns to Watch Party after leaving");
    } finally { await tv.page.context().close(); }
});

test("Start a party and let everyone vote asks for a vote room", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await button(tv, "vote").click();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        assert.equal(fake.createdRooms[0]?.selection_mode, "vote");
    } finally { await tv.page.context().close(); }
});

test("Join party sends the trimmed code and opens the lobby", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await tv.page.locator('[data-focus="code"]').fill(" k7m2qx ");
        await button(tv, "join").click();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        assert.deepEqual(fake.joined, ["k7m2qx"]);
        assert.equal(await tv.page.locator(".watch-party-code").textContent(), "K7M2QX");
    } finally { await tv.page.context().close(); }
});

test("a refused join shows local conflict copy in the warning banner and keeps the code", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        fake.joinFailure = problem(409, "party_closed", "That party has ended.");
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await tv.page.locator('[data-focus="code"]').fill("OLD123");
        await button(tv, "join").click();
        await tv.page.locator(".watch-party-banner").waitFor();
        assert.equal(await tv.page.locator(".watch-party-banner").textContent(), "Something went wrong while talking to the server.");
        assert.equal(await tv.page.locator(".watch-party-banner").getAttribute("role"), "alert");
        assert.equal(await tv.page.locator('[data-focus="code"]').inputValue(), "OLD123");
        assert.equal(await tv.page.locator('.browse[data-view="watchParty:hub"]').count(), 1);
        assert.ok(await tv.focused(), "focus is not lost");
    } finally { await tv.page.context().close(); }
});

test("a wrong code shows local not-found copy, never the server detail", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        fake.joinFailure = problem(404, "room_not_found", "That party code was not found.");
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await tv.page.locator('[data-focus="code"]').fill("NOPE00");
        await button(tv, "join").click();
        await tv.page.locator(".watch-party-banner").waitFor();
        assert.equal(await tv.page.locator(".watch-party-banner").textContent(), "We couldn't find what you were looking for. It may have been removed or moved.");
    } finally { await tv.page.context().close(); }
});

test("Start a party, vote and Join party are all disabled and unfocusable while a request runs", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await tv.page.locator('[data-focus="code"]').fill("K7M2QX");
        assert.equal(await button(tv, "join").getAttribute("aria-disabled"), "false");
        const hold = tv.fake.hold("/watch-together/rooms");
        await button(tv, "create").click();
        await tv.eventually(async () => await button(tv, "create").getAttribute("aria-disabled") === "true", "busy");
        assert.equal(await button(tv, "vote").getAttribute("aria-disabled"), "true");
        assert.equal(await button(tv, "join").getAttribute("aria-disabled"), "true");
        assert.equal(await tv.focused(), "create", "the pressed button keeps focus while its request runs (#1027)");
        await pressDisabled(tv, "vote");
        await pressDisabled(tv, "join");
        hold.release();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        assert.equal(fake.createdRooms.length, 1, "taps while busy send nothing");
        assert.deepEqual(fake.joined, []);
    } finally { await tv.page.context().close(); }
});

test("invalid and foreign invitation links get Apple's rejection text and valid links join by token", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await tv.page.locator('[data-focus="code"]').fill("https://silo.example.test/not-an-invite");
        await button(tv, "join").click();
        await tv.page.locator(".watch-party-banner").waitFor();
        assert.equal(await tv.page.locator(".watch-party-banner").textContent(), "This Watch Party invitation is invalid.");
        assert.deepEqual(fake.joinedTokens, []);

        await tv.page.locator('[data-focus="code"]').fill("https://other.example.test/rooms/join?token=abc");
        await button(tv, "join").click();
        await tv.eventually(
            async () => (await tv.page.locator(".watch-party-banner").textContent()) === "This invitation is for another server. Select that server and open the invitation again.",
            "foreign-server banner",
        );
        assert.deepEqual(fake.joinedTokens, []);

        await tv.page.locator('[data-focus="code"]').fill("auger://watch-party?server=https%3A%2F%2Fsilo.example.test&token=tok-app");
        await button(tv, "join").click();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        assert.deepEqual(fake.joinedTokens, ["tok-app"]);
    } finally { await tv.page.context().close(); }
});

test("a server that stops supporting Watch Party shows the notice, disables the actions and offers Check again", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        fake.state = "disabled";
        await openHub(tv);
        await tv.page.locator(".watch-party-banner").waitFor();
        assert.equal(await tv.page.locator(".watch-party-banner").textContent(), "Watch Party is not available for this profile on this server.");
        assert.equal(await button(tv, "create").getAttribute("aria-disabled"), "true");
        assert.equal(await button(tv, "vote").getAttribute("aria-disabled"), "true");
        assert.equal(await button(tv, "join").getAttribute("aria-disabled"), "true");
        assert.equal(await button(tv, "retry").textContent(), "Check again");
        assert.equal(await tv.focused(), "retry", "focus opens on Check again, the one enabled button");
        const visited = new Set<string>();
        for (const key of [40, 40, 38, 38, 38]) { await tv.remote(key); visited.add(await tv.focused() ?? ""); }
        for (const disabled of ["create", "vote", "join"]) assert.ok(!visited.has(disabled), `${disabled} is disabled and takes no focus`);
        fake.state = "available";
        await button(tv, "retry").click();
        await tv.eventually(async () => await tv.page.locator(".watch-party-banner").count() === 0, "banner clears");
        assert.equal(await button(tv, "create").getAttribute("aria-disabled"), "false");
        assert.equal(await button(tv, "retry").count(), 0);
    } finally { await tv.page.context().close(); }
});

test("a failed support check says so and keeps the entry usable", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        fake.capabilitiesFailure = problem(409, "unavailable", "Down for maintenance.");
        await openHub(tv);
        await tv.page.locator(".watch-party-banner").waitFor();
        assert.equal(
            await tv.page.locator(".watch-party-banner").textContent(),
            "Could not check Watch Party support. Something went wrong while talking to the server.",
        );
        assert.equal(await button(tv, "create").getAttribute("aria-disabled"), "false");
    } finally { await tv.page.context().close(); }
});

test("a Watch Party row that appears while the profile menu is open leaves focus on the row it was on", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const capabilities = { hold: undefined as ReturnType<typeof tv.fake.hold> | undefined };
        await start(tv, new FakeWatchParty(), true, () => { capabilities.hold = tv.fake.hold("/watch-together/capabilities"); });
        await button(tv, "profiles").click();
        await button(tv, "settings").focus();
        assert.equal(await tv.focused(), "settings");
        capabilities.hold?.release();
        await tv.eventually(async () => await button(tv, "watch-party").count() > 0, "Watch Party row appears");
        assert.equal(await tv.focused(), "settings", "the rebuild keeps focus on the row it was on");
    } finally { await tv.page.context().close(); }
});

test("Back from Watch Party restores More on the title opened from Favorites", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        fake.favorite = true;
        const movie = fake.route("GET", "/catalog/items/movie%3Am0001", "p-owner")?.body;
        assert.ok(movie);
        tv.fake.extraRoutes.push((method, path) => method === "GET" && path.startsWith("/favorites?")
            ? { status: 200, body: { items: [movie], page: { has_more: false } } } : undefined);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await tv.remote(10009);
        await tv.page.locator('[data-focus="for_you"]').focus();
        await tv.remote(40);
        await button(tv, "favorites").click();
        await tv.page.locator('[data-view="personal:favorites"] [data-focus="movie:m0001"]').click();
        await button(tv, "more").click();
        await button(tv, "watch-party").click();
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
        await tv.remote(10009);
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), "item:movie:m0001");
        assert.equal(await tv.focused(), "more");
        await tv.remote(10009);
        await tv.page.locator('[data-view="personal:favorites"]').waitFor();
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("starting Watch Party from a title holds on its artwork with a focused spinner instead of flashing the entry page (#783)", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await tv.page.keyboard.press("Escape");
        // Open the first movie card on Home -> Details -> More -> Watch Party.
        await tv.page.locator('.browse-card').first().click();
        await tv.page.locator('.browse[data-view^="item:"]').waitFor();
        const heldCreate = tv.fake.hold("/watch-together/rooms");
        const heldStage = tv.fake.hold("/watch-together/rooms/0b6f3f0e-6c1d-4a39-9d52-3a1f7c7f9e10/staged-selection");
        await button(tv, "more").click();
        await button(tv, "watch-party").waitFor();
        await button(tv, "watch-party").click();
        await tv.page.locator('.browse[data-view="watchParty:starting"]').waitFor();
        assert.equal(await tv.page.locator('.browse[data-view="watchParty:hub"]').count(), 0, "never flashes create-or-join entry");
        assert.equal(await tv.focused(), "starting", "spinner owns focus so Back can cancel a slow start");
        assert.equal(await tv.page.locator('[data-focus="starting"]').getAttribute("aria-label"), "Starting your party");
        assert.equal(await tv.page.locator(".watch-party-backdrop").count(), 1);
        heldCreate.release();
        // While staging is still in flight, keep holding on the artwork spinner rather than flashing an unselected lobby.
        await tv.eventually(async () => tv.fake.requests.some(r => r.path.includes("/staged-selection")), "staging request started");
        assert.equal(await tv.page.locator('.browse[data-view="watchParty:starting"]').count(), 1, "starting preview stays up until staging finishes");
        heldStage.release();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        // Leaving a room with a staged title shows Rejoin {title} on the entry page.
        await button(tv, "options").click();
        await tv.page.locator('.browse[data-view="watchParty:options"]').waitFor();
        await button(tv, "leave").click();
        await tv.page.locator('.browse[data-view="watchParty:hub"]').waitFor();
        assert.equal(await tv.focused(), "rejoin");
        assert.match(await button(tv, "rejoin").textContent() ?? "", /^Rejoin /);
    } finally { await tv.page.context().close(); }
});

declare global { interface Window { hubFocus: (string | null)[] } }

const IME_DONE = 65376;

async function recordFocus(tv: Tv): Promise<() => Promise<(string | null)[]>> {
    await tv.page.evaluate(() => {
        window.hubFocus = [];
        document.addEventListener("focusin", event => window.hubFocus.push(event.target instanceof Element ? event.target.getAttribute("data-focus") : null));
    });
    return async () => await tv.page.evaluate(() => window.hubFocus);
}

async function leaveForRejoin(tv: Tv, fake: FakeWatchParty): Promise<void> {
    await button(tv, "create").click();
    await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
    await tv.eventually(async () => fake.sockets.length === 1, "the room socket opens");
    await button(tv, "options").click();
    await tv.page.locator('.browse[data-view="watchParty:options"]').waitFor();
    await button(tv, "leave").click();
    await tv.page.locator('.browse[data-view="watchParty:hub"]').waitFor();
    await tv.eventually(async () => tv.pendingReplies === 0, "hub settled");
    await afterPaint(tv);
}

for (const { key, path, prepare, refuse } of [
    { key: "create", path: "/watch-together/rooms", prepare: async () => undefined, refuse: (fake: FakeWatchParty) => { fake.createFailure = problem(400, "invalid", "Try again."); } },
    { key: "vote", path: "/watch-together/rooms", prepare: async (tv: Tv) => { await tv.remote(40); }, refuse: (fake: FakeWatchParty) => { fake.createFailure = problem(400, "invalid", "Try again."); } },
    { key: "join", path: "/watch-together/join", prepare: async (tv: Tv) => { await tv.page.locator('[data-focus="code"]').fill("K7M2QX"); await tv.remote(IME_DONE); }, refuse: (fake: FakeWatchParty) => { fake.joinFailure = problem(400, "invalid", "Try again."); } },
    { key: "rejoin", path: "/watch-together/join", prepare: leaveForRejoin, refuse: (fake: FakeWatchParty) => { fake.joinFailure = problem(400, "invalid", "Try again."); } },
] as const) {
    test(`${key} keeps focus while its request runs and after it is refused, and the code field never takes it (#1027)`, async () => {
        const tv = await openTv(browser, { app: "browse" });
        try {
            const fake = await start(tv);
            await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
            await openHub(tv);
            await prepare(tv, fake);
            assert.equal(await tv.focused(), key);
            const sent = (): number => tv.fake.requests.filter(request => request.path === path).length;
            const before = sent();
            refuse(fake);
            const hold = tv.fake.hold(path);
            const focusTrail = await recordFocus(tv);
            await tv.page.keyboard.press("Enter");
            await tv.eventually(async () => await button(tv, key).getAttribute("aria-disabled") === "true", "request running");
            await afterPaint(tv);
            assert.equal(await tv.focused(), key, "the pressed button keeps focus while its request runs");
            await tv.page.keyboard.press("Enter");
            hold.release();
            await tv.page.locator(".watch-party-banner").waitFor();
            await tv.eventually(async () => tv.pendingReplies === 0, "the refusal landed");
            await afterPaint(tv);
            assert.equal(await tv.page.locator(".watch-party-banner").textContent(), "Something went wrong while talking to the server.");
            assert.equal(sent(), before + 1, "Select on the busy button sends no second request");
            assert.equal(await tv.focused(), key, "a refused request leaves focus on the button that was pressed");
            assert.ok(!(await focusTrail()).includes("code"), "the code field never took focus, so the TV keyboard stayed shut");
        } finally { await tv.page.context().close(); }
    });
}

test("Check again keeps focus while it checks, then hands it to Start a party once the server can host, never to the code field (#1027)", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        fake.state = "disabled";
        await openHub(tv);
        await tv.page.locator(".watch-party-banner").waitFor();
        assert.equal(await tv.focused(), "retry");
        const focusTrail = await recordFocus(tv);
        for (const nowAvailable of [false, true]) {
            fake.state = nowAvailable ? "available" : "disabled";
            const hold = tv.fake.hold("/watch-together/capabilities");
            await tv.page.keyboard.press("Enter");
            await tv.eventually(async () => await button(tv, "retry").getAttribute("aria-disabled") === "true", "checking");
            await afterPaint(tv);
            assert.equal(await tv.focused(), "retry", "Check again keeps focus while it checks");
            hold.release();
            await tv.eventually(async () => tv.pendingReplies === 0 && await tv.page.locator('[data-focus="retry"][aria-disabled="true"]').count() === 0, "the check landed");
            await afterPaint(tv);
        }
        assert.equal(await button(tv, "retry").count(), 0);
        assert.equal(await tv.focused(), "create", "with Check again gone, focus goes to the hub's opening target");
        assert.ok(!(await focusTrail()).includes("code"), "the code field never took focus, so the TV keyboard stayed shut");
    } finally { await tv.page.context().close(); }
});

test("a rejoin refused because the party is gone moves focus to Start a party, not the code field (#1027)", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await leaveForRejoin(tv, fake);
        assert.equal(await tv.focused(), "rejoin");
        fake.joinFailure = problem(404, "room_not_found", "That party code was not found.");
        const focusTrail = await recordFocus(tv);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await button(tv, "rejoin").count() === 0, "Rejoin removed");
        await tv.eventually(async () => tv.pendingReplies === 0, "the refusal landed");
        await afterPaint(tv);
        assert.equal(await tv.focused(), "create");
        assert.ok(!(await focusTrail()).includes("code"), "the code field never took focus, so the TV keyboard stayed shut");
    } finally { await tv.page.context().close(); }
});

test("End party opens the hub on Start a party when the room closes over the socket before End answers, not the code field (#1048)", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const fake = await start(tv);
        await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
        await openHub(tv);
        await button(tv, "create").click();
        await tv.page.locator('.browse[data-view="watchParty:lobby"]').waitFor();
        await tv.eventually(async () => fake.sockets.length === 1, "the room socket opens");
        const roomPath = tv.fake.requests.find(request => /^\/watch-together\/rooms\/[^/]+\/ws-ticket$/.test(request.path))?.path.replace(/\/ws-ticket$/, "") ?? "";
        await button(tv, "options").click();
        await button(tv, "end").click();
        const ending = tv.fake.hold(roomPath);
        const focusTrail = await recordFocus(tv);
        await button(tv, "confirm-end").click();
        await tv.eventually(async () => tv.fake.requests.some(request => request.method === "DELETE" && request.path === roomPath), "End party sent");
        fake.push({ type: "room_closed", reason: "host_closed" });
        await tv.page.locator('.browse[data-view="watchParty:hub"]').waitFor();
        await afterPaint(tv);
        assert.equal(await tv.focused(), "create", "the hub opens on Start a party while End party still runs");
        ending.release();
        await tv.eventually(async () => tv.pendingReplies === 0, "End party answered");
        await afterPaint(tv);
        assert.equal(await tv.focused(), "create");
        assert.ok(!(await focusTrail()).includes("code"), "the code field never took focus, so the TV keyboard stayed shut");
    } finally { await tv.page.context().close(); }
});

for (const { remembered, opening } of [{ remembered: false, opening: "create" }, { remembered: true, opening: "rejoin" }] as const) {
    test(`reopening Watch Party while Start a party still runs opens on ${opening}, not the code field${remembered ? ", with a remembered room" : ""} (#1048)`, async () => {
        const tv = await openTv(browser, { app: "browse" });
        try {
            const fake = await start(tv);
            await tv.eventually(async () => (await menuTitles(tv)).includes("Watch Party"), "entry offered");
            await openHub(tv);
            if (remembered) await leaveForRejoin(tv, fake);
            const creates = (): number => tv.fake.requests.filter(request => request.method === "POST" && request.path === "/watch-together/rooms").length;
            const joins = (): number => tv.fake.requests.filter(request => request.path === "/watch-together/join").length;
            const before = { creates: creates(), joins: joins() };
            const creating = tv.fake.hold("/watch-together/rooms");
            await button(tv, "create").click();
            await tv.eventually(async () => await button(tv, "create").getAttribute("aria-disabled") === "true", "create running");
            await tv.remote(10009);
            await tv.page.locator('.browse[data-view="home"]').waitFor();
            const focusTrail = await recordFocus(tv);
            await button(tv, "profiles").click();
            await button(tv, "watch-party").click();
            await tv.page.locator('.browse[data-view="watchParty:hub"]').waitFor();
            await afterPaint(tv);
            assert.equal(await tv.focused(), opening, "the reopened hub lands where it opens with nothing running");
            await tv.page.keyboard.press("Enter");
            await afterPaint(tv);
            assert.deepEqual({ creates: creates(), joins: joins() }, { creates: before.creates + 1, joins: before.joins }, "Select on the disabled button sends nothing");
            creating.release();
            await tv.eventually(async () => tv.pendingReplies === 0, "the create answered");
            assert.ok(!(await focusTrail()).includes("code"), "the code field never took focus, so the TV keyboard stayed shut");
        } finally { await tv.page.context().close(); }
    });
}
