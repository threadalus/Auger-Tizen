import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import type { RequestSpec } from "../../src/api/http.ts";
import { operations } from "../../src/api/operations.ts";
import { browseCache } from "../../src/session/browseCache.ts";
import type { RoomWebSocket } from "../../src/ui/watchPartySocket.ts";
import { HomeRealtimeCoordinator, type HomeRealtimeRefreshRequest, type HomeRealtimeSession } from "../../src/ui/homeRealtime.ts";
import { type AuthorityChange, type AuthorityListener } from "../../src/session/session.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { connected, signIn } from "./support/harness.ts";
import { MemoryPublicStorage } from "./support/keyManager.ts";

class FakeEventsSocket implements RoomWebSocket {
    protocol = "";
    binaryType: BinaryType = "blob";
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    readonly sent: Record<string, unknown>[] = [];
    closedWith: { code: number | undefined; reason: string | undefined } | undefined;
    readonly url: string;
    readonly protocols: string[];
    sendShouldThrow = false;

    constructor(url: string, protocols: string[]) {
        this.url = url;
        this.protocols = protocols;
    }

    send(data: string): void {
        if (this.sendShouldThrow) throw new Error("send failed");
        this.sent.push(JSON.parse(data) as Record<string, unknown>);
    }

    close(code?: number, reason?: string): void {
        if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
            throw new DOMException("Invalid close code", "InvalidAccessError");
        }
        this.closedWith = { code, reason };
    }

    open(protocol = "silo.events.v2"): void {
        this.protocol = protocol;
        this.onopen?.(new Event("open"));
    }

    frame(value: unknown): void {
        const data = typeof value === "string" ? value : JSON.stringify(value);
        this.onmessage?.(new MessageEvent("message", { data }));
    }

    binaryFrame(value: unknown): void {
        const text = typeof value === "string" ? value : JSON.stringify(value);
        const bytes = new TextEncoder().encode(text).buffer;
        this.onmessage?.(new MessageEvent("message", { data: bytes }));
    }

    closeFromServer(code = 1006, reason = ""): void {
        this.onclose?.(new CloseEvent("close", { code, reason }));
    }

    drop(): void {
        this.onerror?.(new Event("error"));
        this.closeFromServer(1006, "");
    }
}

interface RecordedRefresh {
    readonly reason: string;
    readonly refreshLibraries: boolean;
    readonly invalidatedIds: readonly string[] | undefined;
    aborted: boolean;
}

interface MockSessionRig {
    readonly clock: ManualClock;
    readonly sockets: FakeEventsSocket[];
    readonly refreshes: RecordedRefresh[];
    readonly ticketCalls: string[];
    readonly coordinator: HomeRealtimeCoordinator;
    readonly lastSocket: () => FakeEventsSocket;
    setTicketHandler(handler: (signal: AbortSignal, callIndex: number) => Promise<unknown>): void;
    setProfile(id: string | undefined, reason?: AuthorityChange["reason"]): void;
    setDeferred(deferred: boolean): void;
    setRefreshGate(gate: (() => Promise<void>) | undefined): void;
}

function createRig(options: {
    debounceMs?: number;
    deferred?: boolean;
    capabilities?: (signal: AbortSignal) => Promise<unknown>;
    onTVChanged?: () => void;
    onReconnect?: () => void;
} = {}): MockSessionRig {
    const clock = new ManualClock();
    const sockets: FakeEventsSocket[] = [];
    const refreshes: RecordedRefresh[] = [];
    const ticketCalls: string[] = [];
    const listeners = new Set<AuthorityListener>();
    let generation = 1;
    let activeProfileId: string | undefined = "p-owner";
    let deferred = options.deferred ?? false;
    let refreshGate: (() => Promise<void>) | undefined;
    let ticketCount = 0;

    let ticketHandler: (signal: AbortSignal, callIndex: number) => Promise<unknown> = async (_signal, index) => ({
        ticket: `tk_${index}`,
        expires_in: 30,
        max_connection_seconds: 300,
        protocol: "silo.events.v2",
    });

    const session: HomeRealtimeSession = {
        http: { base: { apiRoot: "https://silo.example/api/v2" } } as unknown as HomeRealtimeSession["http"],
        get activeProfile() {
            return activeProfileId === undefined ? undefined : { id: activeProfileId, token: undefined };
        },
        get authorityGeneration() {
            return generation;
        },
        onAuthorityChange(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        async call(spec) {
            assert.equal(spec.profileScoped, true);
            if (spec.path === "/events/capabilities") {
                if (!options.capabilities) throw problemError(404);
                return spec.decode(await options.capabilities(spec.signal!));
            }
            assert.equal(spec.path, "/events/ws-ticket");
            ticketCalls.push(spec.path);
            const raw = await ticketHandler(spec.signal!, ++ticketCount);
            return spec.decode(raw);
        },
    };

    const coordinator = new HomeRealtimeCoordinator({
        session,
        clock,
        debounceMs: options.debounceMs ?? 1000,
        isDeferred: () => deferred,
        ...(options.onTVChanged ? { onTVChanged: options.onTVChanged } : {}),
        ...(options.onReconnect ? { onReconnect: options.onReconnect } : {}),
        socket: (url, protocols) => {
            const ws = new FakeEventsSocket(url, protocols);
            sockets.push(ws);
            return ws;
        },
        refresh: async (req: HomeRealtimeRefreshRequest) => {
            const record: RecordedRefresh = {
                reason: req.reason,
                refreshLibraries: req.refreshLibraries,
                invalidatedIds: req.invalidatedIds,
                aborted: false,
            };
            refreshes.push(record);
            req.signal.addEventListener("abort", () => { record.aborted = true; }, { once: true });
            if (refreshGate !== undefined) {
                await refreshGate();
            }
        },
    });

    return {
        clock,
        sockets,
        refreshes,
        ticketCalls,
        coordinator,
        lastSocket: () => {
            const ws = sockets.at(-1);
            assert.ok(ws, "expected a socket");
            return ws;
        },
        setTicketHandler(handler) { ticketHandler = handler; },
        setProfile(id, reason = "profile_selected") {
            activeProfileId = id;
            generation++;
            for (const listener of [...listeners]) {
                listener({ reason, generation });
            }
        },
        setDeferred(value) { deferred = value; },
        setRefreshGate(gate) { refreshGate = gate; },
    };
}

function problemError(status: number, id = "error", retryAfterSeconds?: number): ApiError {
    return new ApiError({
        kind: "problem",
        problem: { id, title: id, status, detail: "", instance: "", errors: [] },
        retryAfterSeconds,
    });
}

const tvChannels = ["user_state", "catalog", "tv"];
const tvCapability = { state: "available", allowed: true, channels: tvChannels, max_requested_channels: 8 };

for (const [name, lose] of [
    ["refused", async () => { throw problemError(503); }],
    ["expired on arrival", async (clock: ManualClock) => {
        await new Promise<void>(resolve => { clock.schedule(resolve, 1000); });
        return 1;
    }],
] as const) test(`a ticket ${name} counts as one connection loss, and a planned rotation does not`, async () => {
    let reconnects = 0;
    const rig = createRig({ onReconnect: () => { reconnects++; } });
    rig.setTicketHandler(async (_signal, index) => ({
        ticket: `tk_${index}`, expires_in: index === 1 ? await lose(rig.clock) : 30, max_connection_seconds: 300, protocol: "silo.events.v2",
    }));
    const subscribe = () => {
        const socket = rig.lastSocket();
        socket.open();
        socket.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
        return socket;
    };
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();
    await rig.clock.advance(5000);
    assert.equal(rig.sockets.length, 1);
    assert.equal(reconnects, 0);
    const first = subscribe();
    assert.equal(reconnects, 1);
    first.closeFromServer(4003);
    await settle();
    assert.equal(rig.sockets.length, 2);
    subscribe();
    assert.equal(reconnects, 1);
    rig.coordinator.setSurface("inactive");
});

test("TV follows visible Browse, checks one snapshot per connection and rejects stale Profile messages", async () => {
    let changes = 0;
    const rig = createRig({ capabilities: async () => tvCapability, onTVChanged: () => { changes++; } });
    const snapshot = { type: "snapshot", channel: "tv", data: null };
    const change = { type: "event", channel: "tv", event: "tv.guide_changed", data: { lineup_revision: "a" } };
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();
    const first = rig.lastSocket();
    assert.equal(first.url, "wss://silo.example/api/v2/events/ws?channels=user_state,catalog,tv");
    first.open();
    first.frame({ type: "hello", required_action: "none" });
    assert.deepEqual(first.sent, []);
    first.frame(snapshot);
    first.frame({ type: "subscribed", channels: tvChannels });
    first.frame({ ...change, data: { lineup_revision: "a", profile_id: "other" } });
    assert.equal(changes, 0);
    first.frame(snapshot);
    first.frame(snapshot);
    assert.equal(changes, 1);
    rig.coordinator.setSurface("browse");
    first.frame(change);
    first.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
    await rig.clock.advance(1100);
    assert.equal(first.closedWith, undefined);
    assert.equal(changes, 2);
    assert.deepEqual(rig.refreshes, []);
    first.frame({ type: "access_changed" });
    first.closeFromServer(4001);
    await settle();
    assert.equal(changes, 3);
    const second = rig.lastSocket();
    second.open();
    second.frame({ type: "hello", required_action: "subscribe" });
    assert.deepEqual(second.sent, [{ type: "subscribe", channels: tvChannels }]);
    second.frame({ type: "subscribed", channels: tvChannels });
    second.frame(snapshot);
    second.frame({ ...change, event: "tv.collections_changed" });
    assert.equal(changes, 5);
    second.closeFromServer(4001);
    await settle();
    assert.equal(changes, 6);
    const third = rig.lastSocket();
    third.open();
    third.frame({ type: "subscribed", channels: ["catalog"] });
    third.frame(snapshot);
    assert.equal(changes, 6);
    const late = third.onmessage;
    rig.setProfile("p-kid");
    late?.(new MessageEvent("message", { data: JSON.stringify(change) }));
    await settle();
    assert.equal(changes, 6);
    assert.equal(third.closedWith?.code, 1000);
    rig.coordinator.setVisible(false);
    await rig.clock.advance(60000);
    assert.equal(rig.sockets.length, 4);
    assert.equal(rig.lastSocket().closedWith?.code, 1000);
    rig.coordinator.setVisible(true);
    await settle();
    const active = rig.lastSocket();
    active.open();
    active.frame({ type: "subscribed", channels: tvChannels });
    rig.coordinator.setSurface("inactive");
    assert.equal(active.closedWith?.code, 1000);
    await rig.clock.advance(60000);
    assert.equal(rig.sockets.length, 5);
    assert.equal(rig.clock.scheduled, 0);
    rig.coordinator.stop();
});

test("video playback keeps one visible subscription and replaces it on Profile change", async () => {
    const rig = createRig({ capabilities: async () => tvCapability });
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();
    const first = rig.lastSocket();
    first.open();
    first.frame({ type: "subscribed", channels: tvChannels });
    rig.coordinator.setSurface("playback");
    first.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
    await rig.clock.advance(1500);
    assert.equal(rig.lastSocket().closedWith, undefined);
    assert.deepEqual(rig.refreshes, []);
    rig.setProfile("p-kid");
    await settle();
    const second = rig.lastSocket();
    assert.notEqual(second, first);
    assert.equal(first.closedWith?.code, 1000);
    rig.coordinator.setVisible(false);
    assert.equal(second.closedWith?.code, 1000);
    rig.coordinator.stop();
});

test("a late events discovery cannot enable TV under another Profile", async () => {
    let release!: (value: unknown) => void;
    const held = new Promise(resolve => { release = resolve; });
    const signals: AbortSignal[] = [];
    const rig = createRig({ capabilities: async signal => {
        signals.push(signal);
        return signals.length === 1 ? held : { ...tvCapability, channels: ["catalog"] };
    } });
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("browse");
    rig.setProfile("p-kid");
    await settle();
    assert.equal(signals.length, 2);
    assert.equal(signals[0]?.aborted, true);
    release(tvCapability);
    await settle();
    assert.deepEqual(rig.ticketCalls, []);
    rig.coordinator.setSurface("home");
    await settle();
    assert.equal(rig.lastSocket().url, "wss://silo.example/api/v2/events/ws?channels=catalog");
    assert.equal(rig.ticketCalls.length, 1);
    rig.coordinator.stop();
});

test("leaving Browse while TV discovery is pending cancels it before any ticket or socket", async () => {
    let release!: (value: unknown) => void;
    const held = new Promise(resolve => { release = resolve; });
    const signals: AbortSignal[] = [];
    const rig = createRig({ capabilities: async signal => { signals.push(signal); return held; } });
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    rig.coordinator.setSurface("browse");
    rig.coordinator.setSurface("home");
    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.aborted, false);
    rig.coordinator.setSurface("inactive");
    assert.equal(signals[0]?.aborted, true);
    release(tvCapability);
    await settle();
    assert.deepEqual(rig.ticketCalls, []);
    assert.deepEqual(rig.sockets, []);
    rig.coordinator.stop();
});

test("unconfigured events stop before minting a ticket until the Profile changes", async () => {
    let discoveries = 0;
    const rig = createRig({ capabilities: async () => ++discoveries === 1 ? { state: "not_configured" } : tvCapability });
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await rig.clock.advance(120_000);
    assert.equal(discoveries, 1);
    assert.deepEqual(rig.ticketCalls, []);
    assert.deepEqual(rig.sockets, []);
    assert.equal(rig.clock.scheduled, 0);

    rig.setProfile("p-kid");
    await settle();
    assert.equal(discoveries, 2);
    assert.equal(rig.ticketCalls.length, 1);
    assert.equal(rig.sockets.length, 1);
    rig.coordinator.stop();
});

test("TV discovery respects Retry-After and a Server without TV stays Home-only", async () => {
    let calls = 0;
    const rig = createRig({
        capabilities: async () => {
            if (++calls === 1) throw problemError(503, "unavailable", 3);
            return { ...tvCapability, channels: ["user_state", "catalog"] };
        },
        onTVChanged: () => assert.fail("no TV subscription"),
    });
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await rig.clock.advance(2999);
    assert.equal(calls, 1);
    assert.deepEqual(rig.ticketCalls, []);
    await rig.clock.advance(1);
    const socket = rig.lastSocket();
    socket.open();
    socket.frame({ type: "subscribed", channels: tvChannels });
    socket.frame({ type: "snapshot", channel: "tv", data: null });
    assert.deepEqual(socket.sent, [{ type: "subscribe", channels: ["user_state", "catalog"] }]);
    rig.coordinator.setSurface("playback");
    await settle();
    assert.equal(rig.ticketCalls.length, 1);
    assert.equal(rig.sockets.length, 1);
    assert.equal(rig.lastSocket().closedWith, undefined);
    rig.coordinator.setSurface("browse");
    assert.equal(socket.closedWith?.code, 1000);
    await rig.clock.advance(60000);
    assert.equal(calls, 2);
    assert.equal(rig.sockets.length, 1);
    rig.coordinator.setSurface("playback");
    await settle();
    assert.equal(rig.ticketCalls.length, 1);
    assert.equal(rig.sockets.length, 1);
    assert.equal(rig.clock.scheduled, 0);
    rig.coordinator.stop();
});

test("connects with subprotocol ticket, subscribes, resets backoff, and triggers catch-up refresh", async () => {
    const rig = createRig();
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const ws = rig.lastSocket();
    assert.equal(ws.url, "wss://silo.example/api/v2/events/ws?channels=user_state,catalog");
    assert.deepEqual(ws.protocols, ["silo.events.v2", "silo.ticket.tk_1"]);

    ws.open("silo.events.v2");
    assert.deepEqual(ws.sent, [{ type: "subscribe", channels: ["user_state", "catalog"] }]);

    ws.frame({ type: "hello", required_action: "none" });
    assert.equal(ws.sent.length, 1, "does not duplicate subscribe after hello");

    ws.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    // Duplicate subscribed frame should not trigger a second catch-up.
    ws.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    await rig.clock.advance(999);
    assert.equal(rig.refreshes.length, 0);
    await rig.clock.advance(1);
    assert.deepEqual(rig.refreshes.map(r => [r.reason, r.refreshLibraries]), [["catch_up", true]]);

    rig.coordinator.stop();
});

test("retains catch_up with refreshLibraries=true when subscribed arrives during initial Home load and flushes on notifyLoadSettled", async () => {
    const rig = createRig({ deferred: true });
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const first = rig.lastSocket();
    first.open();
    first.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    await rig.clock.advance(2000);
    assert.equal(rig.refreshes.length, 0, "initial load defers subscribed catch-up instead of racing it");

    rig.setDeferred(false);
    rig.coordinator.notifyLoadSettled();
    await settle();
    assert.deepEqual(rig.refreshes.map(r => [r.reason, r.refreshLibraries]), [["catch_up", true]]);

    // Reconnect after drop also triggers catch_up with refreshLibraries=true.
    first.drop();
    await rig.clock.advance(1000);
    const second = rig.lastSocket();
    assert.notEqual(second, first);
    second.open();
    second.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    await rig.clock.advance(1000);
    assert.deepEqual(rig.refreshes.map(r => [r.reason, r.refreshLibraries]), [["catch_up", true], ["catch_up", true]]);

    rig.coordinator.stop();
});

test("closes stalled WebSocket handshake at min(expires_in, 15s) and retries with a fresh ticket", async () => {
    const rig = createRig();
    rig.setTicketHandler(async (_signal, index) => ({
        ticket: `tk_${index}`,
        expires_in: index === 1 ? 8 : 30,
        max_connection_seconds: 300,
        protocol: "silo.events.v2",
    }));
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    // First ticket expires in 8s -> handshake deadline fires at 8s (< 15s cap).
    const first = rig.lastSocket();
    await rig.clock.advance(7999);
    assert.equal(first.closedWith, undefined, "handshake still allowed before ticket expires_in");
    await rig.clock.advance(1);
    assert.deepEqual(first.closedWith, { code: 1000, reason: "handshake_timeout" });

    // 1s retry backoff, then fresh ticket tk_2 with 30s expires_in (capped at 15s).
    await rig.clock.advance(999);
    assert.equal(rig.sockets.length, 1);
    await rig.clock.advance(1);
    assert.equal(rig.sockets.length, 2);
    const second = rig.lastSocket();
    assert.deepEqual(second.protocols, ["silo.events.v2", "silo.ticket.tk_2"]);

    await rig.clock.advance(14_999);
    assert.equal(second.closedWith, undefined, "handshake deadline caps at 15s");
    await rig.clock.advance(1);
    assert.deepEqual(second.closedWith, { code: 1000, reason: "handshake_timeout" });

    // Second failure backs off 2s, then opens cleanly and cancels the handshake timer.
    await rig.clock.advance(2000);
    assert.equal(rig.sockets.length, 3);
    const third = rig.lastSocket();
    third.open();
    await rig.clock.advance(20_000);
    assert.equal(third.closedWith, undefined, "handshake deadline cancelled on open");

    rig.coordinator.stop();
});

test("refuses server selecting wrong subprotocol using normal closure 1000 and enters backoff", async () => {
    const rig = createRig();
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const ws = rig.lastSocket();
    ws.open("wrong.protocol");
    assert.equal(ws.closedWith?.code, 1000, "uses valid browser close code 1000 instead of 1002");
    assert.equal(ws.sent.length, 0);
    ws.frame({ type: "subscribed", channels: ["user_state"] });
    await rig.clock.advance(999);
    assert.equal(rig.sockets.length, 1);
    await rig.clock.advance(1);
    assert.equal(rig.sockets.length, 2, "retries with a fresh ticket after 1s");
    assert.equal(rig.refreshes.length, 0);

    rig.coordinator.stop();
});

test("filters user_state.changed by active profileId and ignores foreign/malformed frames", async () => {
    const rig = createRig();
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const ws = rig.lastSocket();
    ws.open();
    ws.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    rig.coordinator.clearPendingRefresh();

    // Foreign profile, missing profile, malformed JSON, unknown events -> 0 refreshes.
    ws.frame("{malformed json");
    ws.frame({ type: "event", channel: "notifications", event: "notification.created", data: { profile_id: "p-owner" } });
    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-kid", change: "progress" } });
    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { change: "watched" } });
    await rig.clock.advance(3000);
    assert.equal(rig.refreshes.length, 0);

    // Active profile triggers debounced Home refresh (including binary ArrayBuffer frame).
    ws.binaryFrame({
        type: "event",
        channel: "user_state",
        event: "user_state.changed",
        data: { profile_id: "p-owner", content_id: "movie:m1", change: "progress", playback_stopped: true },
    });
    await rig.clock.advance(1000);
    assert.deepEqual(rig.refreshes.map(r => [r.reason, r.refreshLibraries]), [["user_state", false]]);

    rig.coordinator.stop();
});

test("catalog events trigger refresh with refreshLibraries=true, forward invalidatedIds, and coalesce bursts into one refresh plus at most one follow-up", async () => {
    const rig = createRig({ debounceMs: 800 });
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const ws = rig.lastSocket();
    ws.open();
    ws.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    rig.coordinator.clearPendingRefresh();

    // Burst of user_state + catalog events within debounce window.
    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner", change: "progress" } });
    await rig.clock.advance(400);
    ws.frame({ type: "event", channel: "catalog", event: "catalog.item.changed", data: { library_id: "12", content_id: "movie:m2", series_id: "series:s1", change: "added" } });
    await rig.clock.advance(400);
    ws.frame({ type: "event", channel: "catalog", event: "catalog.item.changed", data: { library_id: "12", content_id: "movie:m2", change: "updated" } });
    await rig.clock.advance(400);
    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner", change: "progress" } });
    await rig.clock.advance(799);
    assert.equal(rig.refreshes.length, 0, "trailing debounce resets on each event in burst");

    // Hold the first refresh in flight while more events arrive.
    let releaseRefresh!: () => void;
    rig.setRefreshGate(() => new Promise<void>(resolve => { releaseRefresh = resolve; }));

    await rig.clock.advance(1);
    assert.equal(rig.refreshes.length, 1);
    assert.deepEqual(
        [rig.refreshes[0]?.reason, rig.refreshes[0]?.refreshLibraries, rig.refreshes[0]?.invalidatedIds],
        ["catalog", true, ["movie:m2", "series:s1"]],
    );

    // Multiple events arriving while refresh #1 is in flight collapse into one follow-up.
    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner", change: "watched" } });
    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner", change: "favorite" } });
    await rig.clock.advance(1000);
    assert.equal(rig.refreshes.length, 1, "does not race a second refresh while one is in flight");

    rig.setRefreshGate(undefined);
    releaseRefresh();
    await settle();
    assert.equal(rig.refreshes.length, 2, "runs exactly one follow-up refresh");
    assert.deepEqual([rig.refreshes[1]?.reason, rig.refreshes[1]?.refreshLibraries], ["user_state", false]);

    rig.coordinator.stop();
});

test("BrowseCache.discardMany drops specified catalog/Home entries in one persist while preserving unrelated detail entries", async () => {
    const baseStorage = new MemoryPublicStorage();
    let writes = 0;
    const storage = {
        getItem: (key: string) => baseStorage.getItem(key),
        setItem: (key: string, value: string) => { writes++; baseStorage.setItem(key, value); },
        removeItem: (key: string) => baseStorage.removeItem(key),
    };
    const authority = new AbortController();
    const cache = browseCache(storage, ["srv-1", "acct-1", "p-owner"], authority.signal);

    const storeValue = async <T>(spec: RequestSpec<T>, raw: unknown): Promise<void> => {
        await cache.read(spec, async request => request.decode(raw));
    };
    await storeValue({ ...operations.listHomeSections(), decode: (v: unknown) => v }, { sections: [{ id: "r1" }] });
    await storeValue({ ...operations.listUserLibraries(), decode: (v: unknown) => v }, { items: [{ id: "12" }] });
    await storeValue({ ...operations.getCatalogItem("movie:affected"), decode: (v: unknown) => v }, { id: "movie:affected" });
    await storeValue({ ...operations.listSeriesSeasons("series:affected"), decode: (v: unknown) => v }, { items: [{ number: 1 }] });
    await storeValue({ ...operations.getCatalogItem("movie:unrelated"), decode: (v: unknown) => v }, { id: "movie:unrelated" });

    const writesBefore = writes;
    cache.discardMany([
        operations.listHomeSections(),
        operations.recommendations(),
        operations.listUserLibraries(),
        operations.hiddenLibraries(),
        operations.getCatalogItem("movie:affected"),
        operations.listSeriesSeasons("series:affected"),
        operations.getAudiobook("movie:affected"),
    ]);

    assert.equal(writes, writesBefore + 1, "discardMany persists snapshot once");
    assert.equal(cache.peek({ ...operations.listHomeSections(), decode: (v: unknown) => v }), undefined);
    assert.equal(cache.peek({ ...operations.listUserLibraries(), decode: (v: unknown) => v }), undefined);
    assert.equal(cache.peek({ ...operations.getCatalogItem("movie:affected"), decode: (v: unknown) => v }), undefined);
    assert.equal(cache.peek({ ...operations.listSeriesSeasons("series:affected"), decode: (v: unknown) => v }), undefined);
    assert.deepEqual(
        cache.peek({ ...operations.getCatalogItem("movie:unrelated"), decode: (v: unknown) => v }),
        { id: "movie:unrelated" },
        "unrelated cached detail entry survives routine catalog invalidation",
    );

    // An in-flight read started before discardMany cannot write its stale response back into memory or storage.
    let releaseStaleRead!: () => void;
    const staleSpec = { ...operations.listHomeSections(), decode: (v: unknown) => v };
    const inFlight = cache.read(staleSpec, async request => {
        await new Promise<void>(resolve => { releaseStaleRead = resolve; });
        return request.decode({ sections: [{ id: "stale-row" }] });
    });
    cache.discardMany([operations.listHomeSections()]);
    releaseStaleRead();
    await inFlight;
    assert.equal(cache.peek(staleSpec), undefined, "stale pre-discard Home read does not repopulate memory cache");

    // Verify cold storage with a fresh cache owner over the same storage also has no stale Home snapshot.
    const freshAuthority = new AbortController();
    const freshCache = browseCache(storage, ["srv-1", "acct-1", "p-owner"], freshAuthority.signal);
    assert.equal(freshCache.peek(staleSpec), undefined, "stale pre-discard Home read does not persist to storage");
    freshAuthority.abort();
    authority.abort();
});

test("rotates cleanly on max_connection_seconds and close code 4003 without backoff, never reusing tickets", async () => {
    const rig = createRig();
    rig.setTicketHandler(async (_signal, index) => ({
        ticket: `tk_${index}`,
        expires_in: 30,
        max_connection_seconds: 120,
        protocol: "silo.events.v2",
    }));
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const first = rig.lastSocket();
    first.open();
    first.frame({ type: "subscribed", channels: ["user_state", "catalog"] });

    await rig.clock.advance(120_000);
    assert.equal(first.closedWith?.code, 1000);
    assert.equal(rig.sockets.length, 2, "reconnects immediately at lifetime ceiling");
    const second = rig.lastSocket();
    assert.deepEqual(second.protocols, ["silo.events.v2", "silo.ticket.tk_2"]);

    second.open();
    second.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    second.closeFromServer(4003, "lifetime_ended");
    await settle();
    assert.equal(rig.sockets.length, 3, "4003 rotates immediately without backoff");
    assert.deepEqual(rig.lastSocket().protocols, ["silo.events.v2", "silo.ticket.tk_3"]);

    rig.coordinator.stop();
});

test("discards a ticket if minting took longer than expires_in and backs off without dialing", async () => {
    const rig = createRig();
    rig.setTicketHandler(async (signal, index) => {
        if (index === 1) {
            await new Promise<void>(resolve => {
                const cancel = rig.clock.schedule(resolve, 6000);
                signal.addEventListener("abort", () => { cancel(); resolve(); }, { once: true });
            });
            return { ticket: "expired_tk", expires_in: 5, max_connection_seconds: 300, protocol: "silo.events.v2" };
        }
        return { ticket: "fresh_tk", expires_in: 30, max_connection_seconds: 300, protocol: "silo.events.v2" };
    });
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await rig.clock.advance(6000);
    assert.equal(rig.sockets.length, 0, "expired ticket was never dialed");

    await rig.clock.advance(1000);
    assert.equal(rig.sockets.length, 1);
    assert.deepEqual(rig.lastSocket().protocols, ["silo.events.v2", "silo.ticket.fresh_tk"]);

    rig.coordinator.stop();
});

test("handles access_changed frame and 4001 close with immediate refresh + immediate fresh-ticket reconnect (deduplicated)", async () => {
    const rig = createRig();
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    // Frame followed by 4001 -> single refresh + immediate reconnect.
    const first = rig.lastSocket();
    first.open();
    first.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    rig.coordinator.clearPendingRefresh();
    first.frame({ type: "access_changed" });
    first.closeFromServer(4001, "access_changed");
    await settle();

    assert.equal(rig.refreshes.length, 1);
    assert.deepEqual([rig.refreshes[0]?.reason, rig.refreshes[0]?.refreshLibraries], ["access_changed", true]);
    assert.equal(rig.sockets.length, 2);
    assert.deepEqual(rig.lastSocket().protocols, ["silo.events.v2", "silo.ticket.tk_2"]);

    // 4001 close without preceding frame -> also refreshes immediately + reconnects immediately.
    const second = rig.lastSocket();
    second.open();
    second.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    rig.coordinator.clearPendingRefresh();
    second.closeFromServer(4001, "access_changed");
    await settle();

    assert.equal(rig.refreshes.length, 2);
    assert.deepEqual([rig.refreshes[1]?.reason, rig.refreshes[1]?.refreshLibraries], ["access_changed", true]);
    assert.equal(rig.sockets.length, 3);

    rig.coordinator.stop();
});

test("stops on 4002 credential_invalid and permanent HTTP refusals (404/403/401); backs off exponentially on 4004, 1006, and 503 with capped Retry-After", async () => {
    // 4002 stops reconnecting.
    {
        const rig = createRig();
        rig.coordinator.setVisible(true);
        rig.coordinator.setSurface("home");
        await settle();
        rig.lastSocket().open();
        rig.lastSocket().closeFromServer(4002, "credential_invalid");
        await rig.clock.advance(120_000);
        assert.equal(rig.sockets.length, 1);
        assert.equal(rig.ticketCalls.length, 1);
        rig.coordinator.stop();
    }

    // 404 / 403 / 401 on ws-ticket degrade silently without retrying.
    for (const status of [404, 405, 501, 403, 401]) {
        const rig = createRig();
        rig.setTicketHandler(async () => { throw problemError(status); });
        rig.coordinator.setVisible(true);
        rig.coordinator.setSurface("home");
        await rig.clock.advance(120_000);
        assert.equal(rig.ticketCalls.length, 1, `HTTP ${status} degrades silently`);
        assert.equal(rig.sockets.length, 0);
        rig.coordinator.stop();
    }

    // 4004 and transport failures back off 1s, 2s, 4s, 8s, 16s, 30s and honor Retry-After capped at 60s.
    {
        const rig = createRig();
        let attempt = 0;
        rig.setTicketHandler(async (_signal, index) => {
            attempt = index;
            if (index === 1) throw problemError(503, "dependency_unavailable", 120); // capped at 60s
            return { ticket: `tk_${index}`, expires_in: 30, max_connection_seconds: 300, protocol: "silo.events.v2" };
        });
        rig.coordinator.setVisible(true);
        rig.coordinator.setSurface("home");
        await settle();
        assert.equal(attempt, 1);
        await rig.clock.advance(59_999);
        assert.equal(attempt, 1, "honors Retry-After capped at 60s");
        await rig.clock.advance(1);
        assert.equal(rig.sockets.length, 1);

        // Next failure after a healthy subscribed resets to 1s -> 2s -> 4s -> 8s -> 16s -> 30s.
        rig.lastSocket().open();
        rig.lastSocket().frame({ type: "subscribed", channels: ["user_state"] });
        await rig.clock.advance(1000); // drain catch-up
        rig.lastSocket().closeFromServer(4004, "authority_unavailable");
        await settle();
        for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
            const countBefore: number = rig.sockets.length;
            await rig.clock.advance(delay - 1);
            assert.equal(rig.sockets.length, countBefore, `waits full ${delay}ms`);
            await rig.clock.advance(1);
            assert.equal(rig.sockets.length, countBefore + 1, `reconnects after ${delay}ms`);
            rig.lastSocket().drop();
            await settle();
        }
        rig.coordinator.stop();
    }
});

test("tears down on leaving Home or backgrounding, cancels timers, and triggers catch-up on visibility return even when socket unsupported", async () => {
    const rig = createRig();
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const first = rig.lastSocket();
    first.open();
    first.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    await rig.clock.advance(1000);
    assert.equal(rig.refreshes.length, 1);

    // Pending event debounce timer cancelled when backgrounding.
    first.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner", change: "progress" } });
    rig.coordinator.setVisible(false);
    assert.equal(first.closedWith?.code, 1000);
    await rig.clock.advance(5000);
    assert.equal(rig.refreshes.length, 1, "cancelled pending timer on hidden");

    // Returning to visible reconnects AND runs catch-up.
    rig.coordinator.setVisible(true);
    await settle();
    assert.equal(rig.sockets.length, 2);
    await rig.clock.advance(1000);
    assert.equal(rig.refreshes.length, 2);
    assert.deepEqual([rig.refreshes[1]?.reason, rig.refreshes[1]?.refreshLibraries], ["catch_up", true]);

    // Leaving Home closes socket and prevents reconnects.
    rig.lastSocket().open();
    rig.coordinator.setSurface("browse");
    assert.equal(rig.lastSocket().closedWith?.code, 1000);
    await rig.clock.advance(60_000);
    assert.equal(rig.sockets.length, 2);

    // Even when server does not offer events socket (404), returning visible on Home still schedules catch-up.
    const fallbackRig = createRig();
    fallbackRig.setTicketHandler(async () => { throw problemError(404); });
    fallbackRig.coordinator.setVisible(true);
    fallbackRig.coordinator.setSurface("home");
    await settle();
    assert.equal(fallbackRig.sockets.length, 0);
    fallbackRig.coordinator.setVisible(false);
    fallbackRig.coordinator.setVisible(true);
    await fallbackRig.clock.advance(1000);
    assert.deepEqual(fallbackRig.refreshes.map(r => [r.reason, r.refreshLibraries]), [["catch_up", true]]);

    rig.coordinator.stop();
    fallbackRig.coordinator.stop();
});

test("defers refresh while an overlay is open and flushes once dismissed", async () => {
    const rig = createRig();
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const ws = rig.lastSocket();
    ws.open();
    ws.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    rig.coordinator.clearPendingRefresh();

    rig.setDeferred(true);
    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner", change: "watched" } });
    ws.frame({ type: "event", channel: "catalog", event: "catalog.item.changed", data: { content_id: "m1", change: "added" } });
    await rig.clock.advance(2000);
    assert.equal(rig.refreshes.length, 0, "does not render underneath open overlay");

    rig.setDeferred(false);
    rig.coordinator.notifyOverlayClosed();
    await settle();
    assert.deepEqual(rig.refreshes.map(r => [r.reason, r.refreshLibraries]), [["catalog", true]]);

    rig.coordinator.stop();
});

test("preserves pending high-priority catalog trigger if overlay opens before lower-priority user_state arrives", async () => {
    const rig = createRig();
    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const ws = rig.lastSocket();
    ws.open();
    ws.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    rig.coordinator.clearPendingRefresh();

    // Start debounced catalog event, then open overlay before it fires and receive user_state.changed.
    ws.frame({ type: "event", channel: "catalog", event: "catalog.item.changed", data: {} });
    await rig.clock.advance(500);
    rig.setDeferred(true);
    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
    await rig.clock.advance(2000);
    assert.equal(rig.refreshes.length, 0);

    rig.setDeferred(false);
    rig.coordinator.notifyOverlayClosed();
    await settle();
    assert.deepEqual(rig.refreshes.map(r => [r.reason, r.refreshLibraries]), [["catalog", true]]);

    rig.coordinator.stop();
});

test("clearPendingRefresh aborts an in-flight refresh and suppresses queued follow-ups", async () => {
    const rig = createRig();
    let releaseRefresh: () => void = () => undefined;
    rig.setRefreshGate(() => new Promise<void>(resolve => { releaseRefresh = resolve; }));

    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const ws = rig.lastSocket();
    ws.open();
    ws.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    rig.coordinator.clearPendingRefresh();

    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
    await rig.clock.advance(1000);
    assert.equal(rig.refreshes.length, 1);
    assert.equal(rig.refreshes[0]?.aborted, false);

    // Queue a follow-up while in flight, then clearPendingRefresh (as Settings does on layout change).
    ws.frame({ type: "event", channel: "catalog", event: "catalog.item.changed", data: {} });
    rig.coordinator.clearPendingRefresh();
    assert.equal(rig.refreshes[0]?.aborted, true);

    releaseRefresh();
    await settle();
    await rig.clock.advance(2000);
    assert.equal(rig.refreshes.length, 1, "queued follow-up does not run after clearPendingRefresh");

    rig.coordinator.stop();
});

test("cancelInFlightRefresh aborts an in-flight refresh and clears its follow-up while preserving events deferred during a newer load", async () => {
    const rig = createRig();
    let releaseRefresh: () => void = () => undefined;
    rig.setRefreshGate(() => new Promise<void>(resolve => { releaseRefresh = resolve; }));

    rig.coordinator.setVisible(true);
    rig.coordinator.setSurface("home");
    await settle();

    const ws = rig.lastSocket();
    ws.open();
    ws.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    rig.coordinator.clearPendingRefresh();

    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
    await rig.clock.advance(1000);
    assert.equal(rig.refreshes.length, 1);
    assert.equal(rig.refreshes[0]?.aborted, false);

    // Queue a follow-up, then a regular Home load supersedes the in-flight quiet refresh.
    ws.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
    rig.setDeferred(true);
    rig.coordinator.cancelInFlightRefresh();
    assert.equal(rig.refreshes[0]?.aborted, true);

    // An event arriving during the new regular Home load is deferred, then flushed when notifyLoadSettled runs.
    ws.frame({ type: "event", channel: "catalog", event: "catalog.item.changed", data: { content_id: "movie:m5" } });
    rig.setRefreshGate(undefined);
    releaseRefresh();
    await settle();
    await rig.clock.advance(2000);
    assert.equal(rig.refreshes.length, 1, "superseded follow-up skipped and new event stays deferred during regular load");

    rig.setDeferred(false);
    rig.coordinator.notifyLoadSettled();
    await settle();
    assert.equal(rig.refreshes.length, 2);
    assert.deepEqual(
        [rig.refreshes[1]?.reason, rig.refreshes[1]?.refreshLibraries, rig.refreshes[1]?.invalidatedIds],
        ["catalog", true, ["movie:m5"]],
    );

    rig.coordinator.stop();
});

test("real NativeSession Authority changes abort mints, close socket, and discard late frames", async () => {
    const h = await connected();
    await signIn(h);
    const profiles = await h.core.profiles.list();
    const owner = profiles.find(p => p.id === "p-owner");
    const kid = profiles.find(p => p.id === "p-kid");
    assert.ok(owner && kid);
    assert.equal(h.core.profiles.select(owner).status, "selected");

    const mintSignals: AbortSignal[] = [];
    h.fake.extraRoutes.push((method, path) => {
        if (method === "POST" && path === "/events/ws-ticket") {
            return {
                status: 200,
                body: { ticket: "tk_real_1", expires_in: 30, max_connection_seconds: 300, protocol: "silo.events.v2" },
            };
        }
        return undefined;
    });

    const sockets: FakeEventsSocket[] = [];
    const refreshes: string[] = [];
    const coordinator = new HomeRealtimeCoordinator({
        session: h.core.session,
        clock: h.clock,
        socket: (url, protocols) => {
            const ws = new FakeEventsSocket(url, protocols);
            sockets.push(ws);
            return ws;
        },
        refresh: async req => { refreshes.push(req.reason); },
    });

    const hold = h.fake.hold("/events/ws-ticket", true);
    const origCall = h.core.session.call.bind(h.core.session);
    h.core.session.call = (spec => {
        if (spec.path === "/events/ws-ticket" && spec.signal !== undefined) mintSignals.push(spec.signal);
        return origCall(spec);
    }) as typeof h.core.session.call;

    coordinator.setVisible(true);
    coordinator.setSurface("home");
    await settle();
    assert.equal(mintSignals.length, 1);
    assert.equal(mintSignals[0]?.aborted, false);

    // Switching profile aborts the in-flight ticket mint and starts cleanly under the new authority.
    h.core.session.setProfile({ id: "p-other", token: undefined }, "profile_selected");
    assert.equal(mintSignals[0]?.aborted, true);
    assert.equal(mintSignals.length, 1, "the new Profile must finish discovery before minting");
    await settle();
    assert.deepEqual(h.fake.requests.filter(r => r.path === "/events/capabilities").map(r => r.headers["x-profile-id"]), ["p-owner", "p-other"]);
    assert.equal(mintSignals.length, 2);
    assert.equal(mintSignals[1]?.aborted, false);
    hold.release();
    await settle();

    assert.equal(sockets.length, 1);
    const activeSocket = sockets[0]!;
    activeSocket.open();
    activeSocket.frame({ type: "subscribed", channels: ["user_state", "catalog"] });
    await h.clock.advance(1000);
    assert.deepEqual(refreshes, ["catch_up"]);

    // Sign-out / profile revocation closes the open socket and discards any late frame sent on it.
    await h.core.session.logout();
    assert.equal(activeSocket.closedWith?.code, 1000);
    activeSocket.frame({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-other", change: "watched" } });
    await h.clock.advance(2000);
    assert.deepEqual(refreshes, ["catch_up"], "late frames after authority change trigger zero refreshes");

    coordinator.stop();
    assert.equal(h.clock.scheduled, 0, "no lingering timers after stop");
});
