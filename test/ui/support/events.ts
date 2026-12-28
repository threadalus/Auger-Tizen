import assert from "node:assert/strict";
import type { WebSocketRoute } from "playwright";
import type { Reply } from "../../native/support/fakeSilo.ts";
import type { Tv } from "./tv.ts";

export interface TrackedSocket {
    readonly route: WebSocketRoute;
    readonly url: string;
    readonly protocols: readonly string[];
    readonly sent: Record<string, unknown>[];
    closed: boolean;
    closeCode: number | undefined;
    closeReason: string | undefined;
}

export class FakeEventsServer {
    readonly ticketRequests: { readonly profileId: string | undefined }[] = [];
    readonly sockets: TrackedSocket[] = [];
    private readonly scriptedTickets: Reply[] = [];
    private ticketSeq = 0;

    scriptTicket(...replies: Reply[]): void {
        this.scriptedTickets.push(...replies);
    }

    lastSocket(): TrackedSocket {
        const ws = this.sockets.at(-1);
        assert.ok(ws !== undefined, "expected an events WebSocket connection");
        return ws;
    }

    advertiseTV(tv: Tv): void {
        tv.fake.script("/events/capabilities", { status: 200, body: {
            state: "available", allowed: true, channels: ["user_state", "catalog", "tv"], max_requested_channels: 8,
        } });
    }

    async acceptTV(tv: Tv, index = 0): Promise<TrackedSocket> {
        await tv.eventually(async () => this.sockets.length > index, "events socket");
        const socket = this.sockets[index]!;
        assert.equal(new URL(socket.url).searchParams.get("channels"), "user_state,catalog,tv");
        await this.send(tv, { type: "hello", required_action: "none" }, index);
        await this.send(tv, { type: "subscribed", channels: ["user_state", "catalog", "tv"] }, index);
        return socket;
    }

    async attach(tv: Tv): Promise<void> {
        tv.fake.extraRoutes.push((method, path, headers) => {
            if (method === "POST" && path === "/events/ws-ticket") {
                this.ticketRequests.push({ profileId: headers["x-profile-id"] });
                const scripted = this.scriptedTickets.shift();
                if (scripted !== undefined) return scripted;
                this.ticketSeq++;
                return {
                    status: 200,
                    body: {
                        ticket: `tk_${this.ticketSeq}`,
                        expires_in: 30,
                        max_connection_seconds: 300,
                        protocol: "silo.events.v2",
                    },
                };
            }
            return undefined;
        });

        await tv.page.routeWebSocket(/\/api\/v2\/events\/ws\b/, route => {
            const socket: TrackedSocket = {
                route,
                url: route.url(),
                protocols: route.protocols(),
                sent: [],
                closed: false,
                closeCode: undefined,
                closeReason: undefined,
            };
            this.sockets.push(socket);
            route.onMessage(raw => {
                try {
                    const parsed: unknown = JSON.parse(String(raw));
                    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
                        socket.sent.push(parsed as Record<string, unknown>);
                    }
                } catch {
                    // Ignore malformed client frames.
                }
            });
            route.onClose((code, reason) => {
                socket.closed = true;
                socket.closeCode = code;
                socket.closeReason = reason;
            });
        });
    }

    async acceptSubscribe(tv: Tv, socketIndex = this.sockets.length - 1): Promise<TrackedSocket> {
        await tv.eventually(
            async () => (this.sockets[socketIndex]?.sent.length ?? 0) > 0,
            "events socket subscribe frame",
        );
        const socket = this.sockets[socketIndex];
        assert.ok(socket !== undefined);
        socket.route.send(JSON.stringify({ type: "hello", required_action: "none" }));
        socket.route.send(JSON.stringify({ type: "subscribed", channels: ["user_state", "catalog"] }));
        await deliver(tv);
        return socket;
    }

    async send(tv: Tv, frame: unknown, socketIndex = this.sockets.length - 1): Promise<void> {
        const socket = this.sockets[socketIndex];
        assert.ok(socket !== undefined && !socket.closed, "expected open events socket");
        socket.route.send(typeof frame === "string" ? frame : JSON.stringify(frame));
        await deliver(tv);
    }

    async close(tv: Tv, code = 1000, reason = "", socketIndex = this.sockets.length - 1): Promise<void> {
        const socket = this.sockets[socketIndex];
        assert.ok(socket !== undefined, "expected events socket to close");
        await socket.route.close({ code, reason });
        await deliver(tv);
    }
}

export async function deliver(tv: Tv): Promise<void> {
    // Drain Playwright IPC + browser macrotasks via MessageChannel (never uses page timers or fixed sleeps).
    await tv.page.evaluate(() => new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
    }));
    await tv.page.evaluate(() => new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
    }));
}
