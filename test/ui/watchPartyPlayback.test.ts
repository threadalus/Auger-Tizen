import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";
import { type Browser, type Page, type WebSocketRoute } from "playwright";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { fixture } from "../native/support/fakeSilo.ts";
import { FakeWatchParty, ROOM_FILE_ID, ROOM_ID } from "../native/support/fakeWatchParty.ts";
import { afterPaint, suiteBrowser, openTv, pauseTvClock, type Tv } from "./support/tv.ts";
import { button } from "./support/watchParty.ts";

const ROOT_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const BASE_TIME = Date.UTC(2026, 10, 5, 0, 0, 0);
const PLAYER_CSS = ["theme.css", "app.css", "ui/browse.css", "player/player.css"]
    .map(name => readFileSync(new URL(`../../src/${name}`, import.meta.url), "utf8"))
    .join("\n");

const BACK = 10009;
const ENTER = 13;
const LEFT = 37;
const RIGHT = 39;
const UP = 38;
const DOWN = 40;
const PLAY_PAUSE = 10252;
const PLAY = 415;
const PAUSE = 19;
const REWIND = 412;
const FAST_FORWARD = 417;
const S95C_TIME_UPDATE_MS = 500;

const browser = suiteBrowser();
after(async () => { await browser.close(); });

class SyncFakeWatchParty extends FakeWatchParty {
    playbackState: "idle" | "waiting" | "paused" | "playing" = "idle";
    isPaused = true;
    anchorPositionSeconds = 0;
    attachedSessionId: string | undefined;
    selfSyncing = false;
    guestSyncing = false;
    managesRoom = true;
    withChaptersAndIntro = false;
    autoCommandOnAttach: { readonly action: "play" | "pause"; readonly playbackState: "waiting" | "paused" | "playing"; readonly positionSeconds: number } | undefined;
    private commandSeq = 0;
    private readonly clockNow: () => number;

    constructor(clockNow: () => number) {
        super();
        this.clockNow = clockNow;
    }

    override room(): Record<string, unknown> {
        const base = super.room();
        const host = this.role === "host";
        const canControl = host || this.guestControlPolicy === "guest_play_pause";
        return {
            ...base,
            playback_state: this.playbackState,
            is_paused: this.isPaused,
            anchor_position_seconds: this.anchorPositionSeconds,
            ...(this.attachedSessionId === undefined ? {} : { attached_session_id: this.attachedSessionId }),
            self_can_control_transport: canControl,
            self_can_manage_room: host && this.managesRoom,
            members: [
                { user_id: "1", profile_id: "p-owner", display_name: "Owner", is_host: true, is_self: host, connected: this.hostConnected, is_syncing: host && this.selfSyncing },
                ...(this.guestJoined ? [{ user_id: "2", profile_id: "p-guest", display_name: "Sam", is_host: false, is_self: !host, connected: true, lobby_ready: this.guestReady, is_syncing: host ? this.guestSyncing : this.selfSyncing }] : []),
            ],
        };
    }

    override acceptSocket(route: WebSocketRoute, protocols: readonly string[]): void {
        const socket = { route, protocols, sent: [] as Record<string, unknown>[], closed: false };
        this.sockets.push(socket);
        route.onMessage(message => {
            const frame = JSON.parse(String(message)) as Record<string, unknown>;
            socket.sent.push(frame);
            if (frame.type === "ping") {
                route.send(JSON.stringify({
                    type: "pong",
                    client_sent_at: frame.client_sent_at,
                    server_received_at: frame.client_sent_at,
                    server_sent_at: frame.client_sent_at,
                }));
                return;
            }
            if (frame.type === "lobby_ready" && this.role === "guest") {
                this.guestReady = frame.ready === true;
                this.snapshot();
                return;
            }
            if (frame.type === "attach_session") {
                const sessionId = String(frame.session_id);
                if (this.attachedSessionId !== sessionId) {
                    this.attachedSessionId = sessionId;
                    this.snapshot();
                }
                if (this.autoCommandOnAttach !== undefined) {
                    const cmd = this.autoCommandOnAttach;
                    this.pushCommand(cmd);
                }
                return;
            }
            if (frame.type === "transport_request") {
                const action = frame.action;
                const pos = typeof frame.position_seconds === "number" ? frame.position_seconds : this.anchorPositionSeconds;
                if (action === "pause") {
                    this.playbackState = "paused";
                    this.isPaused = true;
                    this.anchorPositionSeconds = pos;
                    this.snapshot();
                    this.pushCommand({ action: "pause", playbackState: "paused", positionSeconds: pos });
                } else if (action === "play") {
                    this.playbackState = "playing";
                    this.isPaused = false;
                    this.anchorPositionSeconds = pos;
                    this.snapshot();
                    this.pushCommand({ action: "play", playbackState: "playing", positionSeconds: pos });
                } else if (action === "seek") {
                    this.playbackState = "playing";
                    this.isPaused = false;
                    this.anchorPositionSeconds = pos;
                    this.snapshot();
                    this.pushCommand({ action: "seek", playbackState: "playing", positionSeconds: pos });
                }
            }
        });
        route.onClose(() => { socket.closed = true; });
    }

    pushCommand(options: {
        readonly action: "play" | "pause" | "seek";
        readonly playbackState: "waiting" | "paused" | "playing";
        readonly positionSeconds: number;
        readonly sessionId?: string;
    }): void {
        const seq = ++this.commandSeq;
        const commandId = `cmd-${seq}`;
        const now = this.clockNow();
        const issuedAt = new Date(now + seq).toISOString();
        const executeAt = new Date(now).toISOString();
        this.push({
            type: "transport_command",
            command: {
                command_id: commandId,
                selection_revision: Math.max(1, this.selectionRevision),
                action: options.action,
                playback_state: options.playbackState,
                position_seconds: options.positionSeconds,
                issued_at: issuedAt,
                execute_at: executeAt,
                ...(options.sessionId === undefined ? {} : { session_id: options.sessionId }),
            },
        });
    }

    sentOf(type: string): Record<string, unknown>[] {
        return this.sockets.flatMap(socket => socket.sent).filter(frame => frame.type === type);
    }

    override route(
        method: string,
        path: string,
        profileId: string | undefined,
        body?: Record<string, unknown>,
        headers?: Readonly<Record<string, string>>,
    ) {
        const pathname = new URL(path, "https://fake.invalid").pathname;
        if (this.withChaptersAndIntro && method === "GET" && pathname === `/markers/files/${ROOM_FILE_ID}`) {
            return {
                status: 200,
                body: {
                    file_id: ROOM_FILE_ID,
                    marker_segments: [{ kind: "intro", start_seconds: 10, end_seconds: 90 }],
                },
            };
        }
        if (this.withChaptersAndIntro && method === "GET" && /^\/watch\/[^/]+$/.test(pathname)) {
            const baseWatch = fixture("get_watch_state_ok") as Record<string, unknown>;
            const baseVersions = Array.isArray(baseWatch.versions) ? (baseWatch.versions as Record<string, unknown>[]) : [];
            const baseVersion = baseVersions[0] ?? {};
            return {
                status: 200,
                body: {
                    ...baseWatch,
                    versions: [
                        {
                            ...baseVersion,
                            file_id: ROOM_FILE_ID,
                            chapters: [
                                { index: 1, title: "Opening", start_seconds: 0, end_seconds: 300, source: "embedded" },
                                { index: 2, title: "Midpoint", start_seconds: 300, end_seconds: 900, source: "embedded" },
                            ],
                            intro: { start_seconds: 10, end_seconds: 90 },
                            marker_segments: [
                                { kind: "intro", start_seconds: 10, end_seconds: 90, thumbnail_url: "", thumbnail_thumbhash: "AQID" },
                            ],
                        },
                    ],
                },
            };
        }
        const reply = super.route(method, path, profileId, body, headers);
        if (reply !== undefined && reply.status < 400) {
            const url = pathname;
            if (url === `/watch-together/rooms/${ROOM_ID}/playback/start`) {
                this.selectionRevision = Math.max(1, this.selectionRevision);
                this.playbackState = "waiting";
                this.isPaused = true;
            } else if (url === `/watch-together/rooms/${ROOM_ID}/playback/stop`) {
                this.playbackState = "idle";
                this.isPaused = true;
                this.attachedSessionId = undefined;
                this.selfSyncing = false;
            } else if (url === `/watch-together/rooms/${ROOM_ID}/selection`) {
                this.selectionRevision = Math.max(1, this.selectionRevision) + 1;
                if (this.phase === "playing") {
                    this.playbackState = "waiting";
                    this.isPaused = true;
                    this.attachedSessionId = undefined;
                }
            }
        }
        return reply;
    }
}

async function setupAppWithParty(options: {
    readonly role?: "host" | "guest";
    readonly policy?: "host_only" | "guest_play_pause";
    readonly withChaptersAndIntro?: boolean;
    readonly singleProfile?: boolean;
} = {}): Promise<{ tv: Tv; party: SyncFakeWatchParty; playback: FakePlayback; advance: (ms: number) => Promise<void> }> {
    let clockMs = BASE_TIME;
    const tv = await openTv(browser, { app: "application", time: BASE_TIME });
    const party = new SyncFakeWatchParty(() => clockMs);
    const advance = async (ms: number): Promise<void> => {
        clockMs += ms;
        await tv.jump(ms);
    };
    party.role = options.role ?? "host";
    party.guestControlPolicy = options.policy ?? "host_only";
    party.withChaptersAndIntro = options.withChaptersAndIntro === true;
    tv.fake.catalog = party;
    if (options.singleProfile === true) {
        const items = Array.isArray(tv.fake.profiles.items) ? tv.fake.profiles.items : [];
        const owner = items.find((item): item is { readonly id: string } =>
            typeof item === "object" && item !== null && "id" in item && item.id === "p-owner");
        assert.ok(owner !== undefined);
        tv.fake.profiles = { ...tv.fake.profiles, items: [owner] };
        delete tv.fake.profiles.max_profiles;
    }
    new FakeSettings(tv.fake);
    const playback = new FakePlayback(tv.fake);
    const audio = playback.files.get("42")?.audio ?? [];
    playback.files.set(ROOM_FILE_ID, { id: ROOM_FILE_ID, audio, inventory: [] });
    playback.files.set("9002", { id: "9002", audio, inventory: [] });
    playback.items.set("movie:m0004", [ROOM_FILE_ID, "9002"]);
    playback.items.set("movie:m0005", ["9002"]);
    await tv.page.routeWebSocket(/\/watch-together\/rooms\/[^/]+\/ws$/, route => { party.acceptSocket(route, route.protocols()); });

    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    await tv.page.evaluate(() => window.appHarness.storage.setItem("silo.experimental.watchParty", "true"));
    tv.fake.approve(code);
    await advance(5000);
    if (options.singleProfile === true) {
        await tv.page.locator('[data-screen="remember-profile"]').waitFor();
    } else {
        await tv.page.locator('[data-screen="profiles"]').first().waitFor();
        await tv.page.locator('[data-focus="profile:p-owner"]').click();
    }
    await tv.page.locator('[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    await tv.eventually(async () => party.capabilityReads.length >= 2, "Watch Party capabilities loaded");
    return { tv, party, playback, advance };
}

async function openWatchPartyLobby(tv: Tv, party: SyncFakeWatchParty, how: "create" | "join" = "create"): Promise<void> {
    await button(tv, "profiles").click();
    await button(tv, "watch-party").waitFor();
    await button(tv, "watch-party").click();
    await tv.page.locator('[data-view="watchParty:hub"]').waitFor();
    await tv.eventually(async () => tv.pendingReplies === 0, "hub support settled");
    if (how === "join") {
        await tv.page.locator('[data-focus="code"]').fill("K7M2QX");
        await button(tv, "join").click();
    } else {
        await button(tv, "create").click();
    }
    await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
    await tv.eventually(async () => party.sockets.length > 0 && !party.sockets.at(-1)?.closed, "room socket opened");
}

async function preparePartyPlayback(tv: Tv, finishSeeks = true): Promise<void> {
    await tv.page.locator('[data-screen="player"]').waitFor();
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.pendingPrepares > 0), "AVPlay preparation");
    await tv.page.evaluate((finish) => {
        const avplay = window.appHarness.avplay;
        avplay.finishPrepare();
        if (finish && avplay.calls[avplay.calls.length - 1]?.startsWith("seekTo") === true) {
            avplay.finishSeek();
        }
    }, finishSeeks);
}

test("corner capsule delays 500 ms, shows Syncing / Reconnecting, shifts status row, and yields immediately to bufferingPill", async () => {
    const bundle = await build({
        stdin: {
            contents: `
                import { WatchPartyHub } from "./src/ui/watchPartyHub.ts";
                import { mountPlayerScreen } from "./src/player/playerScreen.ts";
                import type { PlaybackView, PlayerControls } from "./src/player/controller.ts";

                const noop = () => undefined;
                let viewListener: ((view: PlaybackView) => void) | undefined;
                const controls: PlayerControls = {
                    setVideo: noop, toggleAutoNext: noop, retryChapters: noop, renewChapterPictures: noop,
                    subscribe: (next) => { viewListener = next; return () => { viewListener = undefined; }; },
                    togglePause: noop, setPaused: noop, companionPlayback: () => undefined, reportCompanionProgress: async () => undefined, pauseForCompanion: noop, resumeAfterCompanion: noop, seekBy: noop, seekToSeconds: noop, skipCredits: noop,
                    back: noop, background: noop, suspend: noop, restore: noop, dismissError: noop,
                    selectAudio: noop, selectSubtitle: noop, selectQuality: noop,
                    retryTrackInfo: noop, retrySettings: noop, retryCompletion: noop,
                    loadEpisodeRow: noop, playNext: noop, showUpNext: noop, cancelAutoplay: noop, stopShuffling: noop, pickAnother: noop, keepWatching: noop,
                    startSubtitleAI: noop, subtitleAIAction: noop, selectAIResult: noop,
                    syncSubtitle: noop, resetSubtitleTiming: noop, selectSecondarySubtitle: noop, subtitleTool: noop,
                    seekThumbnail: async () => undefined,
                    selectBufferingPrimary: noop, selectBufferingKeep: noop, dismissBufferingPill: () => false,
                    setSkipPillShown: noop, setControlsVisible: noop, refreshView: noop,
                };
                const listeners = new Set<() => void>();
                const hub = {
                    state: {
                        supported: true, checking: false, busy: false, error: undefined,
                        room: { roomId: "r1", selectionRevision: 1, phase: "playing", selfRole: "host", selfCanControlTransport: true, selfCanManageRoom: true, guestControlPolicy: "host_only", members: [] },
                        recentRoom: undefined, wasReplaced: false, startingPreview: undefined, connection: "connected",
                        capabilities: undefined, page: { kind: "lobby" }, selected: undefined, selectedUnavailable: false,
                        shelves: [], shelvesLoading: false, shelvesError: undefined, seasons: undefined, episodes: undefined,
                        browseLoading: false, browseError: undefined, votes: {}, pickerPurpose: "select",
                        search: {}, memberState: undefined, memberStateLoading: false, memberStateError: undefined,
                        playbackContext: undefined, playbackSyncStatus: "syncing",
                    },
                    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
                    takeRefocus: () => false,
                } as unknown as WatchPartyHub;

                const root = document.getElementById("root")!;
                mountPlayerScreen(root, controls, undefined, "https://tv.example.test", { hub, isEnded: () => false });
                const baseView: PlaybackView = {
                    phase: "playing", title: "Movie", positionSeconds: 10, durationSeconds: 1000, buffering: false,
                    seekIntervals: { backward: 10, forward: 10 },
                    tracks: { audio: { state: "ready", choices: [{ id: "a", label: "English" }, { id: "b", label: "French" }] }, selectedAudioId: "a", subtitles: [], selectedSubtitleId: undefined, subtitleMode: "off", change: { state: "idle" }, notices: [] },
                };
                viewListener?.(baseView);
                (window as unknown as Record<string, unknown>).harness = {
                    setStatus: (status: "syncing" | "reconnecting" | undefined) => {
                        (hub.state as { playbackSyncStatus: typeof status }).playbackSyncStatus = status;
                        for (const fn of listeners) fn();
                    },
                    changing: () => viewListener?.({ ...baseView, tracks: { ...baseView.tracks, change: { state: "changing" } } }),
                    setBufferingPill: (shown: boolean) => {
                        viewListener?.({
                            ...baseView,
                            ...(shown ? { bufferingPill: { kind: "prompt", remainingMs: 15000, totalMs: 15000, running: true, revision: 1 } } : {}),
                        });
                    },
                };
            `,
            resolveDir: ROOT_DIR,
            loader: "ts",
        },
        bundle: true,
        format: "iife",
        target: "chrome108",
        write: false,
        logLevel: "silent",
    });
    const script = bundle.outputFiles[0]?.text ?? "";
    const page: Page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    await page.route("**/*", async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === "/fonts/InterVariable.woff2") {
            await route.fulfill({ status: 200, contentType: "font/woff2", body: readFileSync(new URL("../../app/fonts/InterVariable.woff2", import.meta.url)) });
            return;
        }
        if (pathname === "/index.html") {
            await route.fulfill({
                status: 200,
                contentType: "text/html",
                body: '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><main id="root"></main><script src="bundle.js"></script></body></html>',
            });
            return;
        }
        if (pathname === "/app.css") {
            await route.fulfill({ status: 200, contentType: "text/css", body: PLAYER_CSS });
            return;
        }
        if (pathname === "/bundle.js") {
            await route.fulfill({ status: 200, contentType: "application/javascript", body: script });
            return;
        }
        await route.abort("internetdisconnected");
    });
    await page.clock.install({ time: new Date("2026-11-10T01:02:03Z") });
    await page.clock.pauseAt(new Date("2026-11-10T01:02:04Z"));
    await page.goto("https://tv.example.test/index.html");
    const capsule = page.locator("[data-watch-party-capsule]");
    try {
        await page.locator('[data-screen="player"]').waitFor();
        await page.clock.runFor(450);
        assert.equal(await capsule.isVisible(), false, "capsule stays hidden before 500 ms");

        await page.clock.runFor(100);
        assert.equal(await capsule.isVisible(), true, "capsule appears after 500 ms");
        assert.equal(await capsule.innerText(), "Syncing with the party…");
        assert.equal(await page.locator(".player-status").evaluate(el => getComputedStyle(el).top), "120px");

        await page.evaluate(() => (window as unknown as { harness: { setStatus(s?: string): void } }).harness.setStatus("reconnecting"));
        assert.equal(await capsule.isVisible(), true);
        assert.equal(await capsule.innerText(), "Reconnecting to the party…");
        await page.locator('[data-focus="audio"]').focus();
        await page.keyboard.press("Enter");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        await page.evaluate(() => (window as unknown as { harness: { changing(): void } }).harness.changing());
        const notice = (await page.locator(".player-status").boundingBox())!;
        const clock = (await page.locator(".player-clock").boundingBox())!;
        assert.ok(clock.y >= notice.y + notice.height, "the clock clears both the sync capsule and track notice");

        await page.evaluate(() => (window as unknown as { harness: { setBufferingPill(v: boolean): void } }).harness.setBufferingPill(true));
        assert.equal(await capsule.isVisible(), false, "bufferingPill yields corner capsule immediately");
        assert.equal(await page.locator(".player-status").evaluate(el => getComputedStyle(el).top), "64px");

        await page.evaluate(() => (window as unknown as { harness: { setBufferingPill(v: boolean): void } }).harness.setBufferingPill(false));
        assert.equal(await capsule.isVisible(), false);
        await page.clock.runFor(500);
        assert.equal(await capsule.isVisible(), true);

        await page.evaluate(() => (window as unknown as { harness: { setStatus(s?: string): void } }).harness.setStatus(undefined));
        assert.equal(await capsule.isVisible(), false);
    } finally {
        await page.context().close();
    }
});

test("Back opens WatchPartyRoomPanel over live player, isolates keys, shows EOF Return everyone to lobby, and auto-dismisses", async () => {
    const { tv, party } = await setupAppWithParty({ role: "host", withChaptersAndIntro: true });
    try {
        await openWatchPartyLobby(tv, party, "create");
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();

        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await button(tv, "start").click();
        await preparePartyPlayback(tv);
        await tv.eventually(async () => party.sentOf("attach_session").length >= 1, "session attached");
        party.playbackState = "playing";
        party.isPaused = false;
        party.snapshot();
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PLAYING"), "playing");

        await tv.remote(BACK);
        assert.equal(await tv.page.locator('[data-screen="watch-party-panel"]').count(), 0);
        await tv.remote(BACK);
        await tv.page.locator('[data-screen="watch-party-panel"]').waitFor();
        assert.equal(await tv.page.locator("object.player-video").count(), 1, "player remains mounted beneath panel");

        const callsBeforePanelKeys = await tv.page.evaluate(() => window.appHarness.avplay.calls.length);
        await tv.down(BACK, true);
        await tv.up(BACK);
        assert.equal(await tv.page.locator('[data-screen="watch-party-panel"]').count(), 1, "repeat Back never closes newly opened panel");
        await tv.remote(LEFT);
        assert.ok(["change", "resume"].includes(await tv.focused() ?? ""), "panel owns focus");
        await tv.remote(PLAY_PAUSE);
        assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.calls.length), callsBeforePanelKeys);

        await button(tv, "change").click();
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:picker:shelves"]').waitFor();
        const pickerMetrics = await tv.page.locator('[data-screen="watch-party-panel"]').evaluate(panel => ({
            paddingLeft: getComputedStyle(panel).paddingLeft,
            headingWeight: getComputedStyle(panel.querySelector(".browse-section-title")!).fontWeight,
        }));
        assert.equal(pickerMetrics.paddingLeft, "88px");
        assert.equal(pickerMetrics.headingWeight, "600");
        await tv.remote(BACK);
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:lobby"]').waitFor();

        await button(tv, "resume").click();
        await tv.page.locator('[data-screen="watch-party-panel"]').waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "pause", "focus returns to Play/Pause");

        await tv.page.evaluate(() => { window.appHarness.avplay.tick(7195000); window.appHarness.avplay.listener?.onstreamcompleted(); });
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PAUSED"), "paused at EOF");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "player");
        assert.equal(await tv.page.locator('[data-screen="watch-party-panel"]').count(), 0);
        await tv.remote(BACK);
        await tv.page.locator('[data-screen="watch-party-panel"]').waitFor();
        const returnLobbyButton = button(tv, "return-lobby");
        assert.equal(await returnLobbyButton.textContent(), "Return everyone to lobby");
        assert.equal(await returnLobbyButton.locator("svg").count(), 1);
        assert.equal(await tv.focused(), "return-lobby");

        await returnLobbyButton.click();
        await tv.page.locator('[data-screen="player"]').waitFor({ state: "detached" });
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
        assert.equal(party.phase, "lobby");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

// silo-apple 8b41df2e: a Watch Party hides only Speed and Auto-play next; the Sleep Timer row is the viewer's own and stays.
test("HUD Video pane keeps only Sleep Timer in the Playback column during a Watch Party", async () => {
    const { tv, party } = await setupAppWithParty({ role: "host", withChaptersAndIntro: true });
    try {
        await openWatchPartyLobby(tv, party, "create");
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await button(tv, "start").click();
        await preparePartyPlayback(tv);
        party.playbackState = "playing";
        party.isPaused = false;
        party.snapshot();
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PLAYING"), "playing");

        await button(tv, "playback").click();
        const playbackCol = tv.page.locator(".player-menu-column-playback");
        assert.equal(await playbackCol.getAttribute("aria-hidden"), null);
        assert.equal(await playbackCol.evaluate(el => el instanceof HTMLElement && el.inert), false);
        assert.equal(await playbackCol.evaluate(el => getComputedStyle(el).opacity), "1");
        assert.equal(await tv.page.locator('[data-focus="video-speed"]').count(), 0, "the room sets the speed");
        assert.equal(await tv.page.locator('[data-focus="auto-next"]').count(), 0, "the room sets what plays next");
        assert.equal(await tv.page.locator('[data-focus="video-sleep"]').count(), 1, "the viewer's own sleep timer stays");

        const boxes = await tv.page.evaluate(() => {
            const pic = document.querySelector<HTMLElement>(".player-menu-column-picture")?.getBoundingClientRect();
            const pb = document.querySelector<HTMLElement>(".player-menu-column-playback")?.getBoundingClientRect();
            return { picW: Math.round(pic?.width ?? 0), pbW: Math.round(pb?.width ?? 0) };
        });
        assert.ok(boxes.picW > 0 && Math.abs(boxes.picW - boxes.pbW) <= 2, "Picture keeps half-width column symmetry");
        await tv.remote(DOWN);
        assert.equal(await tv.focused(), "playback-info");
        await tv.remote(DOWN);
        assert.equal(await tv.focused(), "video-aspect");
        await tv.remote(RIGHT);
        assert.equal(await tv.focused(), "video-aspect", "Right stays in Picture");
        await tv.remote(DOWN);
        assert.equal(await tv.focused(), "video-sleep", "Down reaches the Sleep Timer row");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

for (const startRole of ["host", "guest"] as const) test(`losing seek permission disarms a Watch Party arrow pressed as ${startRole} and released as host`, async () => {
    const { tv, party, advance } = await setupAppWithParty({ role: "host" });
    try {
        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await openWatchPartyLobby(tv, party);
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        await button(tv, "start").click();
        await playRoom(tv, party, 1);
        await pauseTvClock(tv);
        await tv.remote(BACK);
        const press = async () => {
            await tv.down(RIGHT);
            await advance(200);
        };
        if (startRole === "host") await press();
        for (const role of ["guest", "host"] as const) {
            party.role = role;
            party.snapshot();
            await tv.eventually(async () => await tv.page.locator(".player-bar").getAttribute("aria-disabled") === String(role === "guest"), role);
            if (role === "guest" && startRole === "guest") await press();
        }
        await tv.up(RIGHT);
        await advance(350);
        assert.deepEqual(party.sentOf("transport_request"), []);
    } finally { await tv.page.context().close(); }
});

test("a guest without seek permission reads Info, and Stop leaves it for the room panel", async () => {
    const { tv, party } = await setupAppWithParty({ role: "host", withChaptersAndIntro: true });
    try {
        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await openWatchPartyLobby(tv, party);
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        await button(tv, "start").click();
        await playRoom(tv, party, 1);
        await pauseTvClock(tv);
        party.role = "guest";
        party.snapshot();
        await tv.eventually(async () => await tv.page.locator(".player-bar").getAttribute("aria-disabled") === "true", "guest");
        await button(tv, "playback").focus();
        await tv.remote(DOWN);
        assert.equal(await tv.focused(), "shelf-info", "no Chapters row without seek permission");
        await tv.remote(13);
        assert.equal(await tv.focused(), "shelf-details");
        await tv.remote(413);
        assert.equal(await tv.page.locator(".shelf-details:visible").count(), 0);
        assert.equal(await tv.page.evaluate(() => !!document.activeElement!.closest('[role="dialog"]')), true, "the room panel has the remote");
        assert.deepEqual(party.sentOf("transport_request"), []);
    } finally { await tv.page.context().close(); }
});

test("two Right taps on the host's picture send one Watch Party seek 350 ms after the last tap", async () => {
    const { tv, party, advance } = await setupAppWithParty({ role: "host" });
    try {
        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await openWatchPartyLobby(tv, party);
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        await button(tv, "start").click();
        await playRoom(tv, party, 1);
        await pauseTvClock(tv);
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "player");

        const start = Number(await tv.page.locator(".player-bar").getAttribute("aria-valuenow"));
        const seeks = () => party.sentOf("transport_request").filter(frame => frame.action === "seek");
        await tv.remote(RIGHT);
        await advance(100);
        await tv.remote(RIGHT);
        await advance(349);
        assert.equal(seeks().length, 0);
        await advance(1);
        await tv.eventually(async () => seeks().length > 0, "host seek");
        assert.deepEqual(seeks().map(frame => frame.position_seconds), [start + 30 + 30]);
    } finally {
        await tv.page.context().close();
    }
});

test("enforces host_only, guest_play_pause, and host transport, scrub, skip, and chapter permissions", async () => {
    {
        const { tv, party, advance } = await setupAppWithParty({ role: "guest", policy: "host_only", withChaptersAndIntro: true });
        try {
            await openWatchPartyLobby(tv, party, "join");
            party.phase = "playing";
            party.playbackState = "playing";
            party.isPaused = false;
            party.selectedContentId = "movie:m0004";
            party.selectedFileId = ROOM_FILE_ID;
            party.selectionRevision = 1;
            party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
            party.snapshot();
            await preparePartyPlayback(tv);
            await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PLAYING"), "guest playing");

            await tv.page.evaluate(() => window.appHarness.avplay.tick(15000));
            await advance(1000);
            await afterPaint(tv);
            assert.equal(await button(tv, "skip").isVisible(), false, "guest has no skip intro pill");
            assert.equal(await button(tv, "pause").getAttribute("aria-disabled"), "true");
            assert.equal(await button(tv, "backward").count(), 0);
            assert.equal(await button(tv, "forward").count(), 0);
            assert.equal(await button(tv, "position").getAttribute("aria-disabled"), "true");

            const callsBefore = await tv.page.evaluate(() => window.appHarness.avplay.calls.filter(c => c.startsWith("seekTo") || c === "pause" || c === "play").length);
            await tv.remote(PLAY_PAUSE);
            await tv.remote(PAUSE);
            await tv.remote(PLAY);
            await tv.remote(REWIND);
            await tv.remote(FAST_FORWARD);
            await tv.remote(UP);
            assert.equal(await tv.focused(), "position");
            await tv.remote(RIGHT);
            await tv.remote(ENTER);
            assert.equal(await tv.page.locator(".player-bar-preview").count(), 0, "guest cannot enter timeline scrub");

            await button(tv, "playback").click();
            await tv.page.locator('[data-focus="playback-chapters"]').click();
            assert.equal(await tv.focused(), "chapter:0");
            assert.equal(await tv.page.locator('[data-focus="chapter:0"]').getAttribute("aria-disabled"), "true");
            assert.equal(await tv.page.locator('[data-focus="chapter:1"]').getAttribute("aria-disabled"), "true");
            await tv.remote(ENTER);
            assert.equal(party.sentOf("transport_request").length, 0, "host_only guest sends zero transport_request frames");
            const callsAfter = await tv.page.evaluate(() => window.appHarness.avplay.calls.filter(c => c.startsWith("seekTo") || c === "pause" || c === "play").length);
            assert.equal(callsAfter, callsBefore, "host_only guest makes zero local AVPlay transport calls");

            party.guestControlPolicy = "guest_play_pause";
            party.snapshot();
            await tv.remote(BACK);
            assert.equal(await tv.focused(), "playback-chapters");
            await tv.remote(BACK);
            assert.equal(await tv.focused(), "playback");
            await tv.eventually(async () => (await button(tv, "pause").getAttribute("aria-disabled")) === "false", "policy update enables play/pause");
            assert.equal(await button(tv, "position").getAttribute("aria-disabled"), "true");
            await tv.remote(PLAY_PAUSE);
            await tv.eventually(async () => party.sentOf("transport_request").length === 1, "guest_play_pause sends play/pause transport_request");
            assert.equal(party.sentOf("transport_request")[0]?.action, "pause");
            await tv.remote(FAST_FORWARD);
            assert.equal(party.sentOf("transport_request").length, 1, "guest_play_pause still blocks seek");
        } finally {
            await tv.page.context().close();
        }
    }

    {
        const { tv, party, advance } = await setupAppWithParty({ role: "host", withChaptersAndIntro: true });
        try {
            await openWatchPartyLobby(tv, party, "create");
            await button(tv, "choose").click();
            await button(tv, "movie:m0004").click();
            await button(tv, "confirm").click();
            party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
            await button(tv, "start").click();
            await preparePartyPlayback(tv);
            party.playbackState = "playing";
            party.isPaused = false;
            party.snapshot();
            await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PLAYING"), "host playing");
            await tv.page.evaluate(() => window.appHarness.avplay.tick(15000));
            await advance(1000);
            await afterPaint(tv);
            assert.equal(await button(tv, "skip").isVisible(), true, "host sees Skip Intro pill");

            await tv.remote(PLAY_PAUSE);
            await tv.eventually(async () => party.sentOf("transport_request").some(f => f.action === "pause"), "host sends pause");
            await button(tv, "playback").click();
            await tv.page.locator('[data-focus="playback-chapters"]').click();
            assert.equal(await tv.focused(), "chapter:0");
            await tv.remote(RIGHT);
            assert.equal(await tv.focused(), "chapter:1");
            await tv.remote(ENTER);
            await tv.eventually(async () => party.sentOf("transport_request").some(f => f.action === "seek"), "host chapter jump sends seek");
        } finally {
            await tv.page.context().close();
        }
    }
});

test("app-wide lifecycle: holds behind secondary sheets, auto-opens on closing, replaces across revisions, and returns to Browse on stop", async () => {
    const { tv, party } = await setupAppWithParty({ role: "guest" });
    try {
        await openWatchPartyLobby(tv, party, "join");

        await button(tv, "lobby-code").click();
        await tv.page.locator('[data-view="watchParty:invite"]').waitFor();

        party.phase = "playing";
        party.playbackState = "waiting";
        party.isPaused = true;
        party.selectedContentId = "movie:m0004";
        party.selectedFileId = ROOM_FILE_ID;
        party.selectionRevision = 1;
        party.snapshot();
        await afterPaint(tv);
        assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0, "player holds behind secondary Invite sheet");

        await button(tv, "done").click();
        await preparePartyPlayback(tv);
        assert.equal(await tv.page.locator("object.player-video").count(), 1);

        party.selectedContentId = "movie:m0005";
        party.selectedFileId = "9002";
        party.selectionRevision = 2;
        party.attachedSessionId = undefined;
        party.snapshot();
        await tv.eventually(async () => tv.fake.requests.filter(r => r.path === "/playback/start").length >= 2, "replacement playback started");
        await preparePartyPlayback(tv);
        const startCalls = tv.fake.requests.filter(r => r.path === "/playback/start");
        assert.equal(startCalls.at(-1)?.body?.file_id, "9002");

        party.phase = "lobby";
        party.playbackState = "idle";
        party.snapshot();
        await tv.page.locator('[data-screen="player"]').waitFor({ state: "detached" });
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();

        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();
        party.phase = "playing";
        party.playbackState = "waiting";
        party.selectedContentId = "movie:m0004";
        party.selectedFileId = ROOM_FILE_ID;
        party.selectionRevision = 3;
        party.attachedSessionId = undefined;
        party.snapshot();
        await preparePartyPlayback(tv);
        assert.equal(await tv.page.locator('[data-screen="player"]').count(), 1, "auto-opens player from Home");

        party.push({ type: "room_closed", reason: "host_closed" });
        await tv.page.locator('[data-screen="player"]').waitFor({ state: "detached" });
        await tv.page.locator('[data-view="home"]').waitFor();
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("a progress 410 leaves the Watch Party but keeps the explanation until Back", async () => {
    const { tv, party, playback, advance } = await setupAppWithParty({ role: "guest" });
    try {
        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await openWatchPartyLobby(tv, party, "join");
        Object.assign(party, { phase: "playing", playbackState: "waiting", selectedContentId: "movie:m0004", selectedFileId: ROOM_FILE_ID, selectionRevision: 1 });
        party.snapshot();
        await playRoom(tv, party, 1);
        await pauseTvClock(tv);
        const [id] = playback.sessions.keys();
        assert.ok(id);
        playback.endByAdmin(id);
        await advance(10000);
        await tv.eventually(async () => party.sockets.at(-1)?.closed === true, "room left");
        const reports = party.sentOf("state_report").length;
        await advance(60000);
        assert.equal(party.sentOf("state_report").length, reports);
        assert.equal(await tv.page.locator(".player-error-wall").isVisible(), true);
        assert.equal(await tv.focused(), "back");
        await tv.page.clock.resume();
        await tv.remote(BACK);
        await assertHubFocus(tv, "rejoin", "Rejoin Movie 0004");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("dismissing a Watch Party playback error opens WatchPartyRoomPanel instead of leaving the room", async () => {
    const { tv, party } = await setupAppWithParty({ role: "guest" });
    try {
        await openWatchPartyLobby(tv, party, "join");
        tv.fake.script("/playback/start", { status: 403, body: { error: "forbidden", message: "No access to stream" } });
        party.phase = "playing";
        party.playbackState = "waiting";
        party.isPaused = true;
        party.selectedContentId = "movie:m0004";
        party.selectedFileId = ROOM_FILE_ID;
        party.selectionRevision = 1;
        party.snapshot();

        await tv.page.locator('[data-screen="player"]').waitFor();
        await tv.page.locator('[data-focus="back"]').waitFor();
        await button(tv, "back").click();
        await tv.page.locator('[data-screen="watch-party-panel"]').waitFor();
        assert.equal(party.sockets.at(-1)?.closed, false, "room socket stays connected after error Back");

        await tv.remote(BACK);
        await tv.page.locator('[data-screen="watch-party-panel"]').waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "settings-retry", "focus returns to error Retry button");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("defers Watch Party playback takeover while Change Account is open and starts it on dismiss", async () => {
    const { tv, party } = await setupAppWithParty({ role: "guest" });
    try {
        await openWatchPartyLobby(tv, party, "join");
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();

        await button(tv, "profiles").click();
        await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
        await tv.page.locator('[data-view="change-account"]').waitFor();

        party.phase = "playing";
        party.playbackState = "waiting";
        party.isPaused = true;
        party.selectedContentId = "movie:m0004";
        party.selectedFileId = ROOM_FILE_ID;
        party.selectionRevision = 1;
        party.snapshot();
        await afterPaint(tv);

        assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
        assert.equal(await tv.page.locator('[data-view="change-account"]').isVisible(), true);
        assert.equal(await tv.page.evaluate(() => document.activeElement?.closest(".accounts-screen") !== null), true);

        await tv.remote(BACK);
        await tv.page.locator('.accounts-rail button:focus').waitFor();
        assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);

        await tv.remote(BACK);
        await tv.page.locator('[data-view="change-account"]').waitFor({ state: "detached" });
        await preparePartyPlayback(tv);
        assert.equal(await tv.page.locator('[data-screen="player"]').count(), 1);
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("cancels deferred Watch Party playback when the room returns to lobby before Change Account closes", async () => {
    const { tv, party } = await setupAppWithParty({ role: "guest" });
    try {
        await openWatchPartyLobby(tv, party, "join");
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();

        await button(tv, "profiles").click();
        await tv.page.getByRole("menuitem", { name: "Change Account", exact: true }).click();
        await tv.page.locator('[data-view="change-account"]').waitFor();

        party.phase = "playing";
        party.playbackState = "waiting";
        party.isPaused = true;
        party.selectedContentId = "movie:m0004";
        party.selectedFileId = ROOM_FILE_ID;
        party.selectionRevision = 1;
        party.snapshot();
        await afterPaint(tv);
        assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);

        party.phase = "lobby";
        party.playbackState = "idle";
        party.isPaused = true;
        party.snapshot();
        await afterPaint(tv);

        await tv.remote(BACK);
        await tv.page.locator('.accounts-rail button:focus').waitFor();
        await tv.remote(BACK);
        await tv.page.locator('[data-view="change-account"]').waitFor({ state: "detached" });
        await tv.page.locator('[data-view="home"]').waitFor();
        await afterPaint(tv);
        assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
        assert.equal(tv.fake.requests.filter(r => r.path === "/playback/start").length, 0);
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("updates an already-open WatchPartyRoomPanel to Return everyone to lobby as soon as playback reaches EOF", async () => {
    const { tv, party } = await setupAppWithParty({ role: "host", withChaptersAndIntro: true });
    try {
        await openWatchPartyLobby(tv, party, "create");
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();

        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await button(tv, "start").click();
        await preparePartyPlayback(tv);
        await tv.eventually(async () => party.sentOf("attach_session").length >= 1, "session attached");
        party.playbackState = "playing";
        party.isPaused = false;
        party.snapshot();
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PLAYING"), "playing");

        await tv.remote(BACK);
        await tv.remote(BACK);
        await tv.page.locator('[data-screen="watch-party-panel"]').waitFor();
        assert.equal(await button(tv, "resume").count(), 1);

        await tv.page.evaluate(() => { window.appHarness.avplay.tick(7195000); window.appHarness.avplay.listener?.onstreamcompleted(); });
        const returnLobbyButton = button(tv, "return-lobby");
        await returnLobbyButton.waitFor();
        assert.equal(await returnLobbyButton.textContent(), "Return everyone to lobby");
        assert.equal(await button(tv, "resume").count(), 0);
        assert.equal(await tv.focused(), "return-lobby");

        await returnLobbyButton.click();
        await tv.page.locator('[data-screen="player"]').waitFor({ state: "detached" });
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
        assert.equal(party.phase, "lobby");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("WatchPartyRoomPanel keeps the focused row's element through playback and room ticks that change nothing it shows", async () => {
    const { tv, party } = await setupAppWithParty({ role: "host" });
    try {
        await openWatchPartyLobby(tv, party, "create");
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await button(tv, "start").click();
        await preparePartyPlayback(tv);
        await tv.eventually(async () => party.sentOf("attach_session").length >= 1, "session attached");
        party.playbackState = "playing";
        party.isPaused = false;
        party.snapshot();
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PLAYING"), "playing");
        await tv.remote(BACK);
        await tv.remote(BACK);
        const panel = tv.page.locator('[data-screen="watch-party-panel"]');
        await panel.waitFor();

        const tag = (): Promise<void> => tv.page.evaluate(() => { (window as unknown as { tagged?: Element | null }).tagged = document.activeElement; });
        const tagHeld = (): Promise<boolean> => tv.page.evaluate(() => {
            const tagged = (window as unknown as { tagged?: Element | null }).tagged;
            return tagged?.isConnected === true && tagged === document.activeElement;
        });
        let position = 0;
        const playbackTicks = async (): Promise<void> => {
            for (let tick = 0; tick < 4; tick++) {
                position += S95C_TIME_UPDATE_MS;
                await tv.page.evaluate(ms => { window.appHarness.avplay.tick(ms); }, position);
            }
        };

        assert.equal(await tv.focused(), "resume");
        await tag();
        await playbackTicks();
        assert.equal(await tagHeld(), true, "playback ticks keep the focused lobby button");

        party.guestJoined = false;
        party.snapshot();
        await tv.eventually(async () => (await panel.locator(".watch-party-connection").textContent()) === "Open", "a member leaving shows on the lobby");
        assert.equal(await tv.focused(), "resume", "a shown change keeps focus on the same lobby button");

        await button(tv, "options").click();
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:options"]').waitFor();
        await tv.remote(UP);
        assert.equal(await tv.focused(), "leave");
        await tag();
        await playbackTicks();
        party.snapshot();
        party.snapshot();
        party.guestJoined = true;
        party.snapshot();
        await tv.eventually(async () => (await panel.locator(".watch-party-connection").textContent()) === "2 here", "a member joining shows behind the options sheet");
        assert.equal(await tagHeld(), true, "room snapshots and a change behind the sheet keep the focused option row");

        party.guestControlPolicy = "guest_play_pause";
        party.snapshot();
        const policy = button(tv, "policy");
        await tv.eventually(async () => (await policy.locator(".watch-party-option-value").textContent()) === "Guests can play and pause", "the new policy shows on the open sheet");
        assert.equal(await tv.focused(), "leave", "a change on the sheet keeps focus on the same row");
        await policy.click();
        await tv.eventually(async () => party.roomChanges.some(change => change.call === "PATCH /policy"), "policy change sent");
        assert.deepEqual(party.roomChanges.filter(change => change.call === "PATCH /policy").map(change => change.body?.guest_control_policy), ["host_only"]);

        await tv.remote(BACK);
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:lobby"]').waitFor();
        await button(tv, "change").click();
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:picker:shelves"]').waitFor();
        await tv.remote(RIGHT);
        await tag();
        await playbackTicks();
        assert.equal(await tagHeld(), true, "playback ticks keep the focused picker card");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

declare global { interface Window { keptControls: Record<string, Element | null> } }

test("WatchPartyRoomPanel keeps unchanged controls and rows when something else on the same page changes (#1038)", async () => {
    const { tv, party } = await setupAppWithParty({ role: "host" });
    try {
        await openWatchPartyLobby(tv, party, "create");
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await button(tv, "start").click();
        await playRoom(tv, party, 1);
        await tv.remote(BACK);
        await tv.remote(BACK);
        const panel = tv.page.locator('[data-screen="watch-party-panel"]');
        await panel.waitFor();

        const keep = (keys: readonly string[]): Promise<void> => tv.page.evaluate(keys => {
            window.keptControls = Object.fromEntries(keys.map(key => [key, document.querySelector(`[data-screen="watch-party-panel"] [data-focus="${key}"]`)]));
        }, keys);
        const replaced = (): Promise<string[]> => tv.page.evaluate(() => Object.entries(window.keptControls)
            .filter(([key, element]) => element === null || element !== document.querySelector(`[data-screen="watch-party-panel"] [data-focus="${key}"]`))
            .map(([key]) => key));
        const focusedIsKept = (key: string): Promise<boolean> => tv.page.evaluate(key => document.activeElement === window.keptControls[key], key);

        assert.equal(await tv.focused(), "resume");
        await keep(["resume", "change", "lobby-code", "options", "invite"]);
        party.guestSyncing = true;
        party.snapshot();
        await tv.eventually(async () => await panel.locator('.watch-party-seat[data-state="syncing"]').count() === 1, "the guest's seat shows syncing");
        assert.deepEqual(await replaced(), [], "a seat change leaves the page's controls as the same elements");
        assert.equal(await focusedIsKept("resume"), true, "Return to playback keeps focus without being rebuilt");
        const walked: string[] = [];
        for (const key of [LEFT, RIGHT, UP, UP, DOWN, DOWN]) {
            await tv.remote(key);
            walked.push(await tv.page.evaluate(() => document.activeElement?.closest('[data-screen="watch-party-panel"]') === null ? "outside" : document.activeElement?.getAttribute("data-focus") ?? ""));
        }
        assert.deepEqual(walked, ["change", "resume", "invite", "lobby-code", "invite", "resume"], "the remote moves between the controls on screen");

        await button(tv, "options").click();
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:options"]').waitFor();
        await tv.remote(UP);
        assert.equal(await tv.focused(), "leave");
        await keep(["stop", "end", "leave", "close", "policy"]);
        party.guestControlPolicy = "guest_play_pause";
        party.snapshot();
        const policy = button(tv, "policy");
        await tv.eventually(async () => (await policy.locator(".watch-party-option-value").textContent()) === "Guests can play and pause", "the new policy shows on the open sheet");
        assert.deepEqual(await replaced(), [], "the policy row updates in place and the other rows stay (#1058)");
        assert.equal(await focusedIsKept("leave"), true, "the focused row keeps focus without being rebuilt");
        await policy.click();
        await tv.eventually(async () => party.roomChanges.some(change => change.call === "PATCH /policy"), "policy change sent");
        assert.deepEqual(party.roomChanges.filter(change => change.call === "PATCH /policy").map(change => change.body?.guest_control_policy), ["host_only"], "the policy row acts on the policy it shows");

        await tv.eventually(async () => tv.pendingReplies === 0, "the policy change landed");
        await button(tv, "leave").focus();
        await keep(["leave", "close"]);
        party.managesRoom = false;
        party.snapshot();
        await tv.eventually(async () => await button(tv, "policy").count() === 0, "the host rows leave the sheet");
        assert.deepEqual(await replaced(), [], "rows leaving the sheet leave the others in place");
        assert.equal(await focusedIsKept("leave"), true);
        await tv.remote(DOWN);
        assert.equal(await tv.focused(), "close");

        party.managesRoom = true;
        party.snapshot();
        await tv.remote(BACK);
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:lobby"]').waitFor();
        await button(tv, "change").click();
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:picker:shelves"]').waitFor();
        await button(tv, "series:s2").click();
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:episodes"]').waitFor();
        await panel.locator(".watch-party-episode").nth(1).waitFor();
        const line = panel.locator(".watch-party-episodes-line");
        const opening = await line.textContent();
        for (let tick = 0; tick < 4; tick++) await tv.page.evaluate(ms => { window.appHarness.avplay.tick(ms); }, (tick + 1) * S95C_TIME_UPDATE_MS);
        party.snapshot();
        await afterPaint(tv);
        await tv.remote(RIGHT);
        await tv.eventually(async () => (await line.textContent()) !== opening, "focusing the next episode after a redraw updates the line on screen");
        assert.equal(await panel.locator(".watch-party-episodes-line").count(), 1);
        await button(tv, "season:2").click();
        await tv.eventually(async () => (await panel.locator('.watch-party-season-tab[aria-pressed="true"]').textContent()) === "Season 2", "the chosen season shows as pressed with its label unchanged");
        assert.equal(await button(tv, "season:1").getAttribute("aria-pressed"), "false");

        await tv.remote(BACK);
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:picker:shelves"]').waitFor();
        await tv.remote(BACK);
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:lobby"]').waitFor();
        party.togetherNextUp = { content_id: "episode:s1e13", season_number: 1, episode_number: 3, title: "Harbor Lights chapter 1.3", member_count: 2 };
        const pickerPath = tv.fake.requests.find(request => request.path.endsWith("/picker"))?.path ?? "";
        const shelvesRead = tv.fake.hold(pickerPath);
        await button(tv, "change").click();
        await panel.locator('[data-focus="series:s1"]').first().waitFor();
        shelvesRead.release();
        await tv.eventually(async () => tv.pendingReplies === 0, "the shelves read again");
        await afterPaint(tv);
        await panel.locator('[data-focus="series:s1"]').first().click();
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:choice"]').waitFor();
        assert.match(await panel.locator(".watch-party-choice-facts").textContent() ?? "", /^S1 · E3 · /, "a kept card opens the group's next episode as it is now");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("Party options keeps the focused Playback controls row steady when its own value changes, and it sends the value it shows (#1058)", async () => {
    const { tv, party } = await setupAppWithParty({ role: "host" });
    try {
        await openWatchPartyLobby(tv, party, "create");
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await button(tv, "start").click();
        await playRoom(tv, party, 1);
        await tv.remote(BACK);
        await tv.remote(BACK);
        const panel = tv.page.locator('[data-screen="watch-party-panel"]');
        await panel.waitFor();
        await button(tv, "options").click();
        await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:options"]').waitFor();
        for (let step = 0; step < 4; step++) await tv.remote(UP);
        assert.equal(await tv.focused(), "policy");
        await tv.page.evaluate(() => { window.keptControls = { policy: document.activeElement }; });
        const steady = (): Promise<boolean> => tv.page.evaluate(() => window.keptControls.policy?.isConnected === true && document.activeElement === window.keptControls.policy);
        const value = panel.locator('[data-focus="policy"] .watch-party-option-value');
        for (const shown of ["Guests can play and pause", "Host only"]) {
            await tv.page.keyboard.press("Enter");
            await tv.eventually(async () => (await value.textContent()) === shown, `the row shows ${shown}`);
            assert.equal(await steady(), true, `the focused row stays the same element as it shows ${shown}`);
        }
        assert.deepEqual(party.roomChanges.filter(change => change.call === "PATCH /policy").map(change => change.body?.guest_control_policy), ["guest_play_pause", "host_only"], "each press sends the opposite of the policy the row shows");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("defers Watch Party playback takeover while Add Profile is open and starts it on dismiss", async () => {
    const { tv, party } = await setupAppWithParty({ role: "guest", singleProfile: true });
    try {
        await openWatchPartyLobby(tv, party, "join");
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();

        await button(tv, "profiles").click();
        await button(tv, "add-profile").click();
        await tv.page.locator('[data-screen="profile-create"]').waitFor();

        party.phase = "playing";
        party.playbackState = "waiting";
        party.isPaused = true;
        party.selectedContentId = "movie:m0004";
        party.selectedFileId = ROOM_FILE_ID;
        party.selectionRevision = 1;
        party.snapshot();
        await afterPaint(tv);

        assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
        assert.equal(await tv.page.locator('[data-screen="profile-create"]').isVisible(), true);

        await tv.remote(BACK);
        await tv.page.locator('[data-screen="profile-create"]').waitFor({ state: "detached" });
        await preparePartyPlayback(tv);
        assert.equal(await tv.page.locator('[data-screen="player"]').count(), 1);
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

/** Waits until the room's file plays, so Back can open the room panel over it. */
async function playRoom(tv: Tv, party: SyncFakeWatchParty, attaches: number): Promise<void> {
    await preparePartyPlayback(tv);
    await tv.eventually(async () => party.sentOf("attach_session").length >= attaches, "session attached");
    Object.assign(party, { playbackState: "playing", isPaused: false });
    party.snapshot();
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.state === "PLAYING"), "playing");
}

async function leaveFromRoomPanel(tv: Tv): Promise<void> {
    await tv.remote(BACK);
    await tv.remote(BACK);
    await tv.page.locator('[data-screen="watch-party-panel"]').waitFor();
    await button(tv, "options").click();
    await tv.page.locator('[data-screen="watch-party-panel"][data-view="watchParty:options"]').waitFor();
    await button(tv, "leave").click();
}

async function assertHubFocus(tv: Tv, focus: string, label: string): Promise<void> {
    await tv.page.locator('[data-screen="player"]').waitFor({ state: "detached" });
    await tv.page.locator('[data-view="watchParty:hub"]').waitFor();
    await tv.eventually(async () => tv.pendingReplies === 0, "hub settled");
    await afterPaint(tv);
    assert.equal(await tv.focused(), focus);
    assert.equal(await button(tv, focus).textContent(), label);
    assert.equal(await tv.page.evaluate(() => document.activeElement instanceof HTMLInputElement), false, "the code field stays unfocused, so the TV keyboard stays shut");
}

// Hub default focus: WatchPartyHubView.swift:398.
for (const { name, role, end, focus, label, reason } of [
    { name: "a host who started the party and leaves from the room panel", role: "host", end: "leave", focus: "rejoin", label: "Rejoin Movie 0004", reason: undefined },
    { name: "a guest who joined by code and leaves from the room panel", role: "guest", end: "leave", focus: "rejoin", label: "Rejoin Movie 0004", reason: undefined },
    { name: "a party that ends during playback", role: "host", end: "room_closed", focus: "create", label: "Start a party", reason: "This party has ended." },
    { name: "a connection replaced during playback", role: "guest", end: "connection_replaced", focus: "rejoin", label: "Continue here", reason: "This profile joined the party on another device. Rejoin here to take over playback." },
] as const) {
    test(`${name} returns to the hub on ${label}, not the code field (#1001)`, async () => {
        const { tv, party } = await setupAppWithParty({ role });
        try {
            party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
            if (role === "host") {
                await openWatchPartyLobby(tv, party, "create");
                await button(tv, "choose").click();
                await button(tv, "movie:m0004").click();
                await button(tv, "confirm").click();
                await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
                await button(tv, "start").click();
            } else {
                await openWatchPartyLobby(tv, party, "join");
                Object.assign(party, { phase: "playing", playbackState: "waiting", selectedContentId: "movie:m0004", selectedFileId: ROOM_FILE_ID, selectionRevision: 1 });
                party.snapshot();
            }
            await playRoom(tv, party, 1);

            if (end === "leave") await leaveFromRoomPanel(tv);
            else party.push({ type: end, reason: end === "room_closed" ? "host_closed" : "replaced" });

            await assertHubFocus(tv, focus, label);
            assert.deepEqual(await tv.page.locator(".watch-party-banner-text").allTextContents(), reason === undefined ? [] : [reason]);
            assert.deepEqual(tv.console, []);
        } finally {
            await tv.page.context().close();
        }
    });
}

test("a host who rejoins during playback and leaves again returns to the hub on Rejoin, not the code field (#1001)", async () => {
    const { tv, party } = await setupAppWithParty({ role: "host" });
    try {
        party.autoCommandOnAttach = { action: "play", playbackState: "playing", positionSeconds: 0 };
        await openWatchPartyLobby(tv, party, "create");
        await button(tv, "choose").click();
        await button(tv, "movie:m0004").click();
        await button(tv, "confirm").click();
        await tv.page.locator('[data-view="watchParty:lobby"]').waitFor();
        await button(tv, "start").click();
        await playRoom(tv, party, 1);
        await leaveFromRoomPanel(tv);
        await assertHubFocus(tv, "rejoin", "Rejoin Movie 0004");

        await button(tv, "rejoin").click();
        await playRoom(tv, party, 2);
        await leaveFromRoomPanel(tv);
        await assertHubFocus(tv, "rejoin", "Rejoin Movie 0004");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});
