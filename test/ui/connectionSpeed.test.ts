import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser, Page } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { fixture, problem, type Reply } from "../native/support/fakeSilo.ts";
import { assertDisabledRowsFullBrightness } from "./support/disabledRows.ts";
import { afterPaint, suiteBrowser, openTv, type Tv } from "./support/tv.ts";

async function speedHelp(tv: Tv): Promise<string> {
    await tv.page.locator('[data-focus="connection-speed"]').focus();
    return tv.page.locator(".settings-help-text").innerText();
}

const NOW = "2026-01-02T03:04:05.678Z";
const MEASURED = {
    connection: "remote",
    probe: { kbps: 48000, lower_bound: false, measured_at: NOW, transport: "wifi" },
    auto_budget_kbps: 35280,
};

const browser = suiteBrowser();
after(async () => { await browser.close(); });

async function setup(prepare?: (page: Page) => Promise<void>) {
    const tv = await openTv(browser, { app: "browse", ...(prepare === undefined ? {} : { prepare }) });
    tv.fake.catalog = new FakeCatalog();
    const settings = new FakeSettings(tv.fake);
    settings.devicePlayback = false;
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in", "sign in");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    await tv.page.evaluate(() => window.browseHarness.mount(true));
    await tv.page.locator('[data-view="home"]').waitFor();
    await tv.eventually(async () => ["keys=ui.title_art", "keys=ui.card_overlays"].every(key => tv.fake.requests.some(request => request.path.startsWith("/settings/values/effective?") && request.path.includes(key))), "Home settings reads");
    return { tv, settings };
}

async function openSettings(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="performance-mode"]:not([aria-disabled])').waitFor();
}

async function connectionSettled(tv: Tv): Promise<void> {
    await tv.eventually(
        async () => tv.fake.requests.some(request => request.path === "/playback/connection") && tv.pendingReplies === 0,
        "stored connection",
    );
    await afterPaint(tv);
}

function featuresOf(body: Record<string, unknown>): string[] {
    return Array.isArray(body.features) ? body.features.filter((feature): feature is string => typeof feature === "string") : [];
}

function serveConnection(tv: Tv, connection: Record<string, unknown> | "missing", probe?: Reply): void {
    const origin = tv.fake.origin;
    tv.fake.extraRoutes.push((method, path) => {
        if (method === "GET" && path === "/playback/capabilities") {
            return { status: 200, body: { ...fixture("playback_capability_available"), bandwidth_probe_url: `${origin}/api/v2/playback/bandwidth-probe?media_path=true` } };
        }
        if (method === "GET" && path === "/playback/connection") {
            return connection === "missing" ? problem(404, "not_found", "Not found") : { status: 200, body: connection };
        }
        if (method === "GET" && path.split("?")[0] === "/playback/bandwidth-probe") return probe ?? { status: 500, text: "" };
        if (method === "POST" && path === "/playback/bandwidth-probe/results") return { status: 204 };
        return undefined;
    });
}

function probes(tv: Tv) {
    return tv.fake.requests.filter(request => request.path.split("?")[0] === "/playback/bandwidth-probe");
}

function reports(tv: Tv) {
    return tv.fake.requests.filter(request => request.method === "POST" && request.path === "/playback/bandwidth-probe/results");
}

test("Connection speed stays hidden without connection_speed_v1 or buffering_quality_v1", async () => {
    const { tv } = await setup();
    const raw = fixture("playback_capability_available");
    tv.fake.extraRoutes.push((method, path) => {
        if (method === "GET" && path === "/playback/capabilities") {
            return { status: 200, body: { ...raw, features: featuresOf(raw).filter(feature => feature !== "connection_speed_v1" && feature !== "buffering_quality_v1") } };
        }
        return undefined;
    });
    try {
        await openSettings(tv);
        await tv.eventually(async () => tv.fake.requests.some(request => request.path === "/playback/capabilities") && tv.pendingReplies === 0, "capabilities");
        await afterPaint(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        assert.equal(await tv.page.locator('[data-focus="connection-speed"]').count(), 0);
        assert.equal(tv.fake.requests.some(request => request.path === "/playback/connection"), false);
        assert.equal(probes(tv).length, 0);
        assert.deepEqual(await tv.page.locator(".settings-section-header").allTextContents(), ["VIDEO QUALITY", "AUDIO & EPISODES", "VIDEO"]);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Playback shows the stored speed and tests only from Test speed", async () => {
    const { tv } = await setup();
    serveConnection(tv, MEASURED, { status: 429, headers: { "Retry-After": "12" }, body: { title: "wait" } });
    try {
        await openSettings(tv);
        await connectionSettled(tv);
        const reads = tv.fake.requests.filter(request => request.path === "/playback/connection").length;
        const requests = tv.fake.requests.length;
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "appearance");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "playback");
        await tv.page.locator(".settings-connection-line").waitFor();
        assert.equal(tv.fake.requests.length, requests, "focusing Playback adds no request");
        assert.equal(tv.fake.requests.filter(request => request.path === "/playback/connection").length, reads);
        assert.equal(probes(tv).length, 0);
        assert.equal(await tv.page.locator(".settings-connection-line").textContent(), "48 Mbps · measured just now on Wi-Fi");
        assert.equal(await tv.page.locator('[data-focus="connection-speed"] .settings-row-value').textContent(), "Test speed");
        // The two-line speed control ends Video Quality.
        const row = await tv.page.locator('[data-focus="connection-speed"]').evaluate(node => {
            const value = node.querySelector(".settings-row-value") as Element;
            const line = node.querySelector(".settings-connection-line") as Element;
            return { shrink: getComputedStyle(node).flexShrink, height: node.getBoundingClientRect().height, value: getComputedStyle(value).fontWeight, line: getComputedStyle(line).fontWeight };
        });
        assert.deepEqual(row, { shrink: "0", height: 89, value: "600", line: "400" });
        assert.equal(await speedHelp(tv), "Auto plays videos up to 35 Mbps without converting them.");
        assert.deepEqual(await tv.page.locator(".settings-section-header").allTextContents(), ["VIDEO QUALITY", "AUDIO & EPISODES", "VIDEO"]);
        const order = await tv.page.evaluate(() => {
            const bitrate = document.querySelector('[data-focus="bitrate"]');
            const connection = document.querySelector('[data-focus="connection-speed"]');
            const streaming = [...document.querySelectorAll(".settings-section-header")].find(node => node.textContent === "AUDIO & EPISODES");
            if (bitrate === null || connection === null || streaming === undefined) return false;
            return Boolean(bitrate.compareDocumentPosition(connection) & Node.DOCUMENT_POSITION_FOLLOWING)
                && connection.nextElementSibling === streaming;
        });
        assert.equal(order, true);
        const stored = tv.fake.requests.find(request => request.path === "/playback/connection");
        assert.equal(stored?.headers["x-profile-id"], "p-owner");
        assert.ok(stored?.headers.authorization?.startsWith("Bearer "));
        assert.ok(stored?.headers["x-silo-device-id"]);
        await tv.jump(60_000);
        assert.equal(await tv.page.locator(".settings-connection-line").textContent(), "48 Mbps · measured 1 minute ago on Wi-Fi");
        const hold = tv.fake.hold("/playback/bandwidth-probe");
        try {
            await tv.page.locator('[data-focus="connection-speed"]').click();
            await tv.page.locator('[data-focus="connection-speed"] .settings-row-value', { hasText: "Testing…" }).waitFor();
            await tv.eventually(async () => probes(tv).length === 1, "probe download");
            const probe = probes(tv)[0];
            assert.ok(probe?.path.includes("size=1000000000"));
            assert.ok(probe?.path.includes("media_path=true"));
            assert.equal(probe?.headers["x-profile-id"], "p-owner");
            assert.ok(probe?.headers.authorization?.startsWith("Bearer "));
            assert.ok(probe?.headers["x-silo-device-id"]);
            assert.equal(reports(tv).length, 0);
        } finally { hold.release(); }
        await tv.eventually(async () => tv.pendingReplies === 0, "probe answer");
        await tv.page.getByText("Try again in 12 seconds", { exact: true }).waitFor();
        assert.equal(reports(tv).length, 0);
        await tv.jump(12_000);
        assert.equal(await tv.page.getByText("Try again in 12 seconds", { exact: true }).count(), 0);
        assert.equal(await tv.page.locator(".settings-connection-line").textContent(), "48 Mbps · measured 1 minute ago on Wi-Fi");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a failed speed test says to try again and does not report", async () => {
    const { tv } = await setup();
    serveConnection(tv, MEASURED);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="connection-speed"]').waitFor();
        assert.equal(probes(tv).length, 0);
        await tv.page.locator('[data-focus="connection-speed"]').click();
        await tv.page.getByText("Couldn't measure the connection speed. Try again.", { exact: true }).waitFor();
        assert.equal(probes(tv).length, 1);
        assert.equal(reports(tv).length, 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("leaving Playback cancels the test without a failure", async () => {
    const { tv } = await setup();
    serveConnection(tv, MEASURED);
    const hold = tv.fake.hold("/playback/bandwidth-probe");
    try {
        await openSettings(tv);
        await connectionSettled(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator(".settings-connection-line").waitFor();
        await tv.page.locator('[data-focus="connection-speed"]').click();
        await tv.page.locator('[data-focus="connection-speed"] .settings-row-value', { hasText: "Testing…" }).waitFor();
        await tv.eventually(async () => probes(tv).length === 1, "probe started");
        await tv.page.locator('[data-focus="general"]').click();
        await tv.page.locator('[data-focus="performance-mode"]:not([aria-disabled])').waitFor();
        assert.equal(reports(tv).length, 0);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator(".settings-connection-line").waitFor();
        assert.equal(await tv.page.locator(".settings-connection-line").textContent(), "48 Mbps · measured just now on Wi-Fi");
        assert.equal(await tv.page.locator(".browse-error").count(), 0);
        assert.equal(await tv.page.locator('[data-focus="connection-speed"] .settings-row-value').textContent(), "Test speed");
    } finally { hold.release(); }
    try {
        await tv.eventually(async () => tv.pendingReplies === 0, "cancelled probe settled");
        assert.equal(await tv.page.locator(".browse-error").count(), 0);
        assert.equal(reports(tv).length, 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("an unmeasured connection and a playback sample use Apple's lines", async () => {
    const { tv } = await setup();
    serveConnection(tv, { connection: "remote" });
    try {
        await openSettings(tv);
        await connectionSettled(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator(".settings-connection-line").waitFor();
        assert.equal(await tv.page.locator(".settings-connection-line").textContent(), "Not measured yet");
        assert.doesNotMatch(await speedHelp(tv), /Auto plays videos up to/);
        assert.equal(await tv.page.locator('[data-focus="connection-speed"] .settings-row-value').textContent(), "Test speed");
    } finally { await tv.page.context().close(); }
    const sample = await setup();
    serveConnection(sample.tv, { connection: "remote", playback_sample: { kbps: 51200, measured_at: "2026-01-02T01:04:05.678Z" } });
    try {
        await openSettings(sample.tv);
        await connectionSettled(sample.tv);
        await sample.tv.page.locator('[data-focus="playback"]').click();
        await sample.tv.page.locator(".settings-connection-line").waitFor();
        assert.equal(await sample.tv.page.locator(".settings-connection-line").textContent(), "Faster than 51 Mbps · seen during playback 2 hours ago");
        assert.doesNotMatch(await speedHelp(sample.tv), /Auto plays videos up to/);
    } finally { await sample.tv.page.context().close(); }
    const bound = await setup();
    serveConnection(bound.tv, { connection: "remote", probe: { kbps: 115000, lower_bound: true, measured_at: NOW, transport: "wifi" } });
    try {
        await openSettings(bound.tv);
        await connectionSettled(bound.tv);
        await bound.tv.page.locator('[data-focus="playback"]').click();
        await bound.tv.page.locator(".settings-connection-line").waitFor();
        assert.equal(await bound.tv.page.locator(".settings-connection-line").textContent(), "Faster than 115 Mbps · measured just now on Wi-Fi");
    } finally { await bound.tv.page.context().close(); }
});

test("a missed connection read still offers Test speed", async () => {
    const { tv } = await setup();
    serveConnection(tv, "missing");
    try {
        await openSettings(tv);
        await connectionSettled(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator(".settings-connection-line").waitFor();
        assert.equal(await tv.page.locator(".settings-connection-line").textContent(), "Not measured yet");
        assert.equal(await tv.page.locator('[data-focus="connection-speed"] .settings-row-value').textContent(), "Test speed");
        assert.equal(probes(tv).length, 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Test speed while offline fails without a download", async () => {
    const { tv } = await setup();
    serveConnection(tv, MEASURED);
    try {
        await openSettings(tv);
        await connectionSettled(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator(".settings-connection-line").waitFor();
        await tv.page.evaluate(() => {
            Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
        });
        await tv.page.locator('[data-focus="connection-speed"]').click();
        await tv.page.getByText("Couldn't measure the connection speed. Try again.", { exact: true }).waitFor();
        assert.equal(await tv.page.locator(".settings-connection-line").textContent(), "48 Mbps · measured just now on Wi-Fi");
        assert.equal(probes(tv).length, 0);
        assert.equal(reports(tv).length, 0);
    } finally { await tv.page.context().close(); }
});

test("a cellular connection skips the test", async () => {
    const { tv } = await setup(async (page) => {
        await page.addInitScript(() => {
            Object.defineProperty(navigator, "connection", { configurable: true, value: { type: "cellular", saveData: false } });
        });
    });
    serveConnection(tv, MEASURED);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator(".settings-connection-line").waitFor();
        assert.equal(await tv.page.locator(".settings-connection-line").textContent(), "Speed tests are skipped on cellular, and the Cellular Quality settings apply.");
        assert.equal(await tv.page.locator('[data-focus="connection-speed"] .settings-row-value').count(), 0);
        assert.doesNotMatch(await speedHelp(tv), /Auto plays videos up to/);
        assert.equal(await tv.page.locator('[data-focus="connection-speed"]').getAttribute("aria-disabled"), "true");
        await assertDisabledRowsFullBrightness(tv, ["connection-speed"]);
        await tv.page.locator('[data-focus="connection-speed"]').click({ force: true });
        assert.equal(probes(tv).length, 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

const LIMIT = { kbps: 44000, observed_at: "2026-01-02T12:00:00Z", expires_at: "2026-01-09T12:00:00Z" };
const LIMITED = { connection: "remote", learned_limit: LIMIT, probe: { kbps: 48000, lower_bound: false, measured_at: NOW, transport: "wifi" }, auto_budget_kbps: 35280 };

/** Serves the connection document with a learned limit that DELETE clears, as the server does. */
function serveLimit(tv: Tv, options: { without?: readonly string[]; resetFails?: boolean } = {}) {
    const raw = fixture("playback_capability_available");
    const state = { limit: true, deletes: 0 };
    tv.fake.extraRoutes.push((method, path) => {
        if (method === "GET" && path === "/playback/capabilities") {
            return { status: 200, body: { ...raw, features: featuresOf(raw).filter(feature => !(options.without ?? []).includes(feature)) } };
        }
        if (method === "GET" && path === "/playback/connection") return { status: 200, body: state.limit ? LIMITED : { connection: "remote", learned_limit: null } };
        if (method === "DELETE" && path === "/playback/connection/learned-limit") {
            state.deletes += 1;
            if (options.resetFails === true && state.deletes === 1) return problem(500, "internal_error", "Server error");
            state.limit = false;
            return { status: 204 };
        }
        return undefined;
    });
    return state;
}

test("clearing a learned limit returns focus to Live TV buffer when available", async () => {
    const { tv, settings } = await setup();
    settings.revision = 39;
    settings.bufferingRows = true;
    settings.liveBufferDefault = 5;
    serveLimit(tv);
    try {
        tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live"], live_buffer_default_seconds: 5 } });
        await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await tv.page.locator('[data-focus="live"]').waitFor();
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const limit = tv.page.locator('[data-focus="learned-limit"]');
        await limit.waitFor();
        await tv.page.locator('[data-focus="live-buffer"]').focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "learned-limit");
        await tv.page.keyboard.press("Enter");
        await limit.waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "live-buffer");
    } finally { await tv.page.context().close(); }
});

test("the learned limit sits under the buffering row and Reset clears it with focus kept", async () => {
    const { tv, settings } = await setup();
    settings.bufferingRows = true;
    serveLimit(tv);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="learned-limit"]');
        await row.waitFor();
        assert.equal(await row.locator(".settings-row-title").textContent(), "Limited to 44 Mbps after buffering on Jan 2");
        assert.equal(await row.locator(".settings-row-value").textContent(), "Reset");
        const order = await tv.page.evaluate(() => {
            const nodes = ["buffering-mode", "learned-limit"].map(key => document.querySelector(`[data-focus="${key}"]`));
            const speed = document.querySelector('[data-focus="connection-speed"]');
            if (nodes.some(node => node === null) || speed === null) return false;
            return ((nodes[0] as Node).compareDocumentPosition(nodes[1] as Node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
                && ((nodes[1] as Node).compareDocumentPosition(speed) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        });
        assert.equal(order, true);
        assert.equal(await speedHelp(tv), "Auto plays videos up to 35 Mbps without converting them.");
        const reads = tv.fake.requests.filter(request => request.path === "/playback/connection").length;
        await row.focus();
        assert.equal(await tv.page.locator(".settings-help-text").innerText(), "Auto plays the original file when your connection allows.");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.requests.some(request => request.method === "DELETE" && request.path === "/playback/connection/learned-limit"), "reset request");
        const reset = tv.fake.requests.find(request => request.method === "DELETE" && request.path === "/playback/connection/learned-limit");
        assert.equal(reset?.headers["x-profile-id"], "p-owner");
        assert.ok(reset?.headers.authorization?.startsWith("Bearer "));
        assert.ok(reset?.headers["x-silo-device-id"]);
        await tv.page.locator('[data-focus="learned-limit"]').waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "buffering-mode");
        // The server's Auto budget counted the limit, so the Connection group reads again.
        await tv.eventually(async () => tv.fake.requests.filter(request => request.path === "/playback/connection").length > reads, "connection re-read");
        assert.equal(await tv.page.locator(".browse-error").count(), 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Reset leaves focus alone when the user has already moved to Test speed", async () => {
    const { tv, settings } = await setup();
    settings.bufferingRows = true;
    serveLimit(tv);
    const hold = tv.fake.hold("/playback/connection/learned-limit");
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="learned-limit"]');
        await row.waitFor();
        await row.focus();
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.requests.some(request => request.method === "DELETE" && request.path === "/playback/connection/learned-limit"), "reset request");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "connection-speed");
        hold.release();
        await tv.page.locator('[data-focus="learned-limit"]').waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "connection-speed");
    } finally { hold.release(); await tv.page.context().close(); }
});

test("choosing Never hides the learned limit and the Auto budget live, and Automatically brings them back", async () => {
    const { tv, settings } = await setup();
    settings.bufferingRows = true;
    serveLimit(tv);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="learned-limit"]').waitFor();
        assert.match(await speedHelp(tv), /Auto plays videos up to/);
        await tv.page.locator('[data-focus="buffering-mode"]').click();
        await tv.page.locator('[data-focus="choice:never"]').click();
        await tv.page.locator('[data-focus="buffering-mode"] [aria-current]', { hasText: "Never" }).waitFor();
        assert.equal(await tv.page.locator('[data-focus="learned-limit"]').count(), 0);
        assert.doesNotMatch(await speedHelp(tv), /Auto plays videos up to/);
        await tv.page.locator('[data-focus="buffering-mode"]').click();
        await tv.page.locator('[data-focus="choice:always"]').click();
        await tv.page.locator('[data-focus="buffering-mode"] [aria-current]', { hasText: "Auto" }).waitFor();
        await tv.page.locator('[data-focus="learned-limit"]').waitFor();
        assert.match(await speedHelp(tv), /Auto plays videos up to/);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a failed Reset keeps the row and says to try again, and the next Reset clears the message", async () => {
    const { tv, settings } = await setup();
    settings.bufferingRows = true;
    serveLimit(tv, { resetFails: true });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="learned-limit"]');
        await row.waitFor();
        await row.focus();
        await tv.page.keyboard.press("Enter");
        const warning = tv.page.getByText("Couldn't reset the limit. Try again.", { exact: true });
        await warning.waitFor();
        assert.equal(await warning.getAttribute("role"), "alert");
        assert.equal(await tv.page.locator('[data-focus="learned-limit"]').count(), 1);
        assert.equal(await tv.focused(), "learned-limit");
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="learned-limit"]').waitFor({ state: "detached" });
        assert.equal(await warning.count(), 0);
        assert.equal(await tv.focused(), "buffering-mode");
    } finally { await tv.page.context().close(); }
});

test("the learned limit is hidden for Never, for no limit, and without buffering_quality_v1", async () => {
    const never = await setup();
    never.settings.bufferingRows = true;
    serveLimit(never.tv);
    try {
        const deviceId = never.tv.fake.requests.find(r => r.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        never.settings.device("p-owner", deviceId).set("playback.buffering_quality_mode", "never");
        await openSettings(never.tv);
        await connectionSettled(never.tv);
        await never.tv.page.locator('[data-focus="playback"]').click();
        await never.tv.page.locator(".settings-connection-line").waitFor();
        assert.equal(await never.tv.page.locator('[data-focus="buffering-mode"] [aria-current]').textContent(), "Never");
        assert.equal(await never.tv.page.locator('[data-focus="learned-limit"]').count(), 0);
        // SettingsViewModel.swift:626-632: the budget counts the limit, which Never ignores.
        assert.equal(await speedHelp(never.tv), "Auto plays the original file when your connection allows.");
    } finally { await never.tv.page.context().close(); }

    const unadvertised = await setup();
    unadvertised.settings.bufferingRows = true;
    serveLimit(unadvertised.tv, { without: ["buffering_quality_v1"] });
    try {
        await openSettings(unadvertised.tv);
        await connectionSettled(unadvertised.tv);
        await unadvertised.tv.page.locator('[data-focus="playback"]').click();
        await unadvertised.tv.page.locator(".settings-connection-line").waitFor();
        assert.equal(await unadvertised.tv.page.locator('[data-focus="learned-limit"]').count(), 0);
    } finally { await unadvertised.tv.page.context().close(); }

    const none = await setup();
    none.settings.bufferingRows = true;
    serveConnection(none.tv, { connection: "remote", learned_limit: null });
    try {
        await openSettings(none.tv);
        await none.tv.page.locator('[data-focus="playback"]').click();
        await none.tv.page.locator('[data-focus="buffering-mode"]').waitFor();
        await connectionSettled(none.tv);
        assert.equal(await none.tv.page.locator('[data-focus="learned-limit"]').count(), 0);
    } finally { await none.tv.page.context().close(); }
});

test("the learned limit shows without connection_speed_v1 and without the mode row, and Reset focuses Maximum Bitrate", async () => {
    const { tv } = await setup();
    serveLimit(tv, { without: ["connection_speed_v1"] });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="learned-limit"]');
        await row.waitFor();
        assert.equal(await tv.page.locator('[data-focus="buffering-mode"]').count(), 0);
        assert.deepEqual(await tv.page.locator(".settings-section-header").allTextContents(), ["VIDEO QUALITY", "AUDIO & EPISODES", "VIDEO"]);
        const reads = tv.fake.requests.filter(request => request.path === "/playback/connection").length;
        await row.focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="learned-limit"]').waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "bitrate");
        assert.equal(tv.fake.requests.filter(request => request.path === "/playback/connection").length, reads, "no Connection group, so no re-read");
    } finally { await tv.page.context().close(); }
});
