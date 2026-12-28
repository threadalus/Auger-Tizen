import { decodeEventsChannels, decodeEventsSocketTicket, type EventsChannel, type EventsSocketTicket } from "../contracts/v2/events.ts";
import type { RequestSpec } from "./http.ts";

export const eventsOperations = {
    eventsCapabilities: (): RequestSpec<readonly EventsChannel[]> => ({
        method: "GET",
        path: "/events/capabilities",
        retry: "safe",
        decode: decodeEventsChannels,
    }),
    /** Single-use `silo.events.v2` WebSocket ticket minted under the active Profile Authority. */
    eventsSocketTicket: (): RequestSpec<EventsSocketTicket> => ({
        method: "POST",
        path: "/events/ws-ticket",
        retry: "never",
        replayAfterRefresh: false,
        decode: decodeEventsSocketTicket,
    }),
};
