import assert from "node:assert/strict";
import { test } from "node:test";
import { eventsOperations } from "../../src/api/eventsOperations.ts";
import { operations } from "../../src/api/operations.ts";
import {
    decodeEventsServerFrame,
    decodeEventsSocketTicket,
    encodeEventsSubscribe,
    EVENTS_CLOSE_ACCESS_CHANGED,
    EVENTS_CLOSE_AUTHORITY_UNAVAILABLE,
    EVENTS_CLOSE_CREDENTIAL_INVALID,
    EVENTS_CLOSE_LIFETIME_ENDED,
    EVENTS_SOCKET_PROTOCOL,
    EVENTS_TICKET_PREFIX,
    eventsSocketHandshake,
    HOME_EVENTS_CHANNELS,
} from "../../src/contracts/v2/events.ts";
import { WireError } from "../../src/contracts/v2/wire.ts";

test("events socket constants match the /api/v2 realtime protocol", () => {
    assert.equal(EVENTS_SOCKET_PROTOCOL, "silo.events.v2");
    assert.equal(EVENTS_TICKET_PREFIX, "silo.ticket.");
    assert.deepEqual(HOME_EVENTS_CHANNELS, ["user_state", "catalog"]);
    assert.deepEqual(
        [
            EVENTS_CLOSE_ACCESS_CHANGED,
            EVENTS_CLOSE_CREDENTIAL_INVALID,
            EVENTS_CLOSE_LIFETIME_ENDED,
            EVENTS_CLOSE_AUTHORITY_UNAVAILABLE,
        ],
        [4001, 4002, 4003, 4004],
    );
});

test("decodeEventsSocketTicket accepts valid silo.events.v2 tickets within bounds", () => {
    assert.deepEqual(
        decodeEventsSocketTicket({
            ticket: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            expires_in: 30,
            max_connection_seconds: 300,
            protocol: "silo.events.v2",
        }),
        {
            ticket: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            expiresIn: 30,
            maxConnectionSeconds: 300,
            protocol: "silo.events.v2",
        },
    );
    assert.deepEqual(
        decodeEventsSocketTicket({
            ticket: "a-B_9",
            expires_in: 1,
            max_connection_seconds: 1,
            protocol: "silo.events.v2",
        }),
        {
            ticket: "a-B_9",
            expiresIn: 1,
            maxConnectionSeconds: 1,
            protocol: "silo.events.v2",
        },
    );
});

test("decodeEventsSocketTicket rejects malformed, out-of-range, or unsafe tickets without echoing values", () => {
    const secret = "secret token with spaces";
    assert.throws(
        () => decodeEventsSocketTicket({
            ticket: secret,
            expires_in: 30,
            max_connection_seconds: 300,
            protocol: "silo.events.v2",
        }),
        (error: unknown) => error instanceof WireError && !error.message.includes(secret),
    );
    for (const bad of [
        null,
        [],
        "ticket",
        { ticket: "tk_1", expires_in: 30, max_connection_seconds: 300, protocol: "silo.events.v1" },
        { ticket: "tk_1", expires_in: 30, max_connection_seconds: 300 },
        { ticket: "", expires_in: 30, max_connection_seconds: 300, protocol: "silo.events.v2" },
        { ticket: "tk/1", expires_in: 30, max_connection_seconds: 300, protocol: "silo.events.v2" },
        { ticket: "tk.1", expires_in: 30, max_connection_seconds: 300, protocol: "silo.events.v2" },
        { ticket: "tk=1", expires_in: 30, max_connection_seconds: 300, protocol: "silo.events.v2" },
        { ticket: "tk_1", expires_in: 0, max_connection_seconds: 300, protocol: "silo.events.v2" },
        { ticket: "tk_1", expires_in: 31, max_connection_seconds: 300, protocol: "silo.events.v2" },
        { ticket: "tk_1", expires_in: 1.5, max_connection_seconds: 300, protocol: "silo.events.v2" },
        { ticket: "tk_1", expires_in: 30, max_connection_seconds: 0, protocol: "silo.events.v2" },
        { ticket: "tk_1", expires_in: 30, max_connection_seconds: 301, protocol: "silo.events.v2" },
        { ticket: "tk_1", expires_in: 30, max_connection_seconds: 10.5, protocol: "silo.events.v2" },
    ]) {
        assert.throws(() => decodeEventsSocketTicket(bad), WireError, JSON.stringify(bad));
    }
});

test("eventsSocketHandshake converts apiRoot to ws/wss with subprotocols only and preserves proxy path", () => {
    const ticket = {
        ticket: "tk_live_1",
        expiresIn: 30,
        maxConnectionSeconds: 300,
        protocol: "silo.events.v2" as const,
    };
    const httpsHandshake = eventsSocketHandshake("https://silo.example/api/v2", ticket);
    assert.deepEqual(httpsHandshake, {
        url: "wss://silo.example/api/v2/events/ws?channels=user_state,catalog",
        protocols: ["silo.events.v2", "silo.ticket.tk_live_1"],
    });
    assert.equal(httpsHandshake.url.includes("tk_live_1"), false);
    assert.equal(httpsHandshake.url.includes("token="), false);
    assert.equal(httpsHandshake.url.includes("ticket="), false);

    const httpProxyHandshake = eventsSocketHandshake("http://192.168.1.50:8090/silo/api/v2/", ticket);
    assert.deepEqual(httpProxyHandshake, {
        url: "ws://192.168.1.50:8090/silo/api/v2/events/ws?channels=user_state,catalog",
        protocols: ["silo.events.v2", "silo.ticket.tk_live_1"],
    });

    assert.throws(() => eventsSocketHandshake("wss://silo.example/api/v2", ticket), RangeError);
    assert.throws(() => eventsSocketHandshake("https://user:pass@silo.example/api/v2", ticket), RangeError);
    assert.throws(() => eventsSocketHandshake("https://silo.example/api/v2?token=x", ticket), RangeError);
    assert.throws(() => eventsSocketHandshake("https://silo.example/api/v2#frag", ticket), RangeError);
    assert.throws(() => eventsSocketHandshake("https://silo.example/api/v2", ticket, []), RangeError);
});

test("encodeEventsSubscribe encodes the subscribe frame for requested channels", () => {
    assert.deepEqual(
        JSON.parse(encodeEventsSubscribe()),
        { type: "subscribe", channels: ["user_state", "catalog"] },
    );
});

test("decodeEventsServerFrame decodes hello, subscribed, user_state, catalog, access_changed and ignores invalid frames safely", () => {
    assert.deepEqual(
        decodeEventsServerFrame(JSON.stringify({
            type: "hello",
            schema_version: 2,
            connection_id: "c1",
            available_channels: ["user_state", "catalog"],
            required_action: "subscribe",
        })),
        { type: "hello", requiredAction: "subscribe" },
    );
    assert.deepEqual(
        decodeEventsServerFrame(JSON.stringify({ type: "hello", required_action: "none" })),
        { type: "hello", requiredAction: "none" },
    );
    assert.deepEqual(
        decodeEventsServerFrame(JSON.stringify({ type: "subscribed", channels: ["user_state", "catalog", 42] })),
        { type: "subscribed", channels: ["user_state", "catalog"] },
    );
    assert.deepEqual(
        decodeEventsServerFrame(JSON.stringify({ type: "access_changed" })),
        { type: "access_changed" },
    );
    assert.deepEqual(
        decodeEventsServerFrame(JSON.stringify({
            type: "event",
            channel: "user_state",
            event: "user_state.changed",
            event_id: "01J",
            timestamp: "2026-11-19T23:42:54Z",
            data: {
                profile_id: "p-owner",
                content_id: "episode-1",
                series_id: "series-1",
                change: "progress",
                playback_stopped: true,
            },
        })),
        {
            type: "user_state_changed",
            profileId: "p-owner",
            contentId: "episode-1",
            seriesId: "series-1",
            change: "progress",
            playbackStopped: true,
        },
    );
    for (const eventName of ["catalog.item.changed", "catalog.library.changed", "library.item_added", "metadata.updated"]) {
        assert.deepEqual(
            decodeEventsServerFrame(JSON.stringify({
                type: "event",
                channel: "catalog",
                event: eventName,
                data: { library_id: "3", content_id: "movie-1", series_id: "series-7", change: "added" },
            })),
            { type: "catalog_changed", event: eventName, contentId: "movie-1", seriesId: "series-7" },
        );
    }
    assert.deepEqual(
        decodeEventsServerFrame(JSON.stringify({
            type: "event",
            channel: "catalog",
            event: "catalog.library.changed",
            data: { library_id: "3", content_id: "", series_id: 99 },
        })),
        { type: "catalog_changed", event: "catalog.library.changed" },
    );

    for (const ignored of [
        "",
        "not json{",
        "null",
        "[]",
        "42",
        JSON.stringify({}),
        JSON.stringify({ type: 123 }),
        JSON.stringify({ type: "snapshot", channel: "user_state", data: null }),
        JSON.stringify({ type: "error", code: "rate_limited", message: "slow down" }),
        JSON.stringify({ type: "unknown_future_frame" }),
        JSON.stringify({ type: "event", channel: "notifications", event: "notification.created", data: {} }),
        JSON.stringify({ type: "event", channel: "user_state", event: "user_state.other", data: { profile_id: "p-owner" } }),
        JSON.stringify({ type: "event", channel: "user_state", event: "user_state.changed" }),
        JSON.stringify({ type: "event", channel: "user_state", event: "user_state.changed", data: {} }),
        JSON.stringify({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "" } }),
        JSON.stringify({ type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: 123 } }),
    ]) {
        assert.deepEqual(decodeEventsServerFrame(ignored), { type: "ignored" }, ignored);
    }
});

test("events discovery respects permissions, channel limits and older Servers", () => {
    const spec = eventsOperations.eventsCapabilities();
    assert.deepEqual([spec.method, spec.path, spec.retry], ["GET", "/events/capabilities", "safe"]);
    const available = { state: "available", allowed: true, channels: ["catalog", "tv_admin", "tv", "user_state"], max_requested_channels: 8 };
    assert.deepEqual(spec.decode(available), ["user_state", "catalog", "tv"]);
    assert.deepEqual(spec.decode({ ...available, channels: ["catalog", "user_state"] }), HOME_EVENTS_CHANNELS);
    assert.deepEqual(spec.decode({ ...available, max_requested_channels: 2 }), HOME_EVENTS_CHANNELS);
    assert.deepEqual(spec.decode({ ...available, allowed: false }), []);
    assert.deepEqual(spec.decode({ state: "not_configured" }), []);
    assert.throws(() => spec.decode({ ...available, channels: "tv" }), WireError);
});

test("only TV snapshots and lineup changes with a revision or null invalidate access", () => {
    const decode = (frame: unknown) => decodeEventsServerFrame(JSON.stringify(frame));
    const snapshot = { type: "snapshot", channel: "tv", data: null };
    const event = { type: "event", channel: "tv", event: "tv.guide_changed", data: null };
    assert.deepEqual(decode(snapshot), { type: "tv_snapshot" });
    assert.deepEqual(decode(event), { type: "tv_changed" });
    assert.deepEqual(decode({ ...event, event: "tv.collections_changed", data: { lineup_revision: "x" } }), { type: "tv_changed" });
    for (const bad of [
        { ...event, event: "tv.session_ended" }, { ...event, channel: "tv_admin" },
        { ...event, data: { lineup_revision: 4 } }, { ...snapshot, data: {} }, { ...snapshot, data: [] },
    ]) assert.deepEqual(decode(bad), { type: "ignored" });
});

test("TV session ends need a session and a reason on the TV channel", () => {
    const decode = (data: unknown, channel = "tv", profile_id?: string) =>
        decodeEventsServerFrame(JSON.stringify({ type: "event", channel, event: "tv.session_ended", profile_id, data }));
    const body = { session_id: "s1", reason: "source_changed" };
    const end = { type: "tv_session_ended", sessionId: "s1", reason: "source_changed" };
    assert.deepEqual(decode(body), end);
    assert.deepEqual(decode({ ...body, profile_id: "p-owner" }), { ...end, profileId: "p-owner" });
    assert.deepEqual(decode(body, "tv", "p-owner"), { ...end, profileId: "p-owner" });
    assert.deepEqual(decode({ ...body, profile_id: "p-other" }, "tv", "p-owner"), { type: "ignored" });
    assert.deepEqual(decode(body, "catalog"), { type: "ignored" });
    for (const data of [null, [], {}, { reason: "expired" }, { session_id: "s1" }, { ...body, reason: 3 },
        { ...body, session_id: " " }, { ...body, reason: "" }, { ...body, profile_id: null }]) {
        assert.deepEqual(decode(data), { type: "ignored" });
    }
});

test("eventsSocketTicket operation targets POST /events/ws-ticket with no transport retry", () => {
    const spec = eventsOperations.eventsSocketTicket();
    assert.equal(spec.method, "POST");
    assert.equal(spec.path, "/events/ws-ticket");
    assert.equal(spec.retry, "never");
    assert.equal(spec.decode, decodeEventsSocketTicket);
    assert.equal(typeof operations.eventsSocketTicket, "function");
});
