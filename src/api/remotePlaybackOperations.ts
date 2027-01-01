import { decodeRemoteSnapshot, type RemoteResponseRequest, type RemoteSyncRequest, type RemoteSnapshot, type RemoteTransportRequest } from "../contracts/v2/remotePlayback.ts";
import type { JsonBody, RequestSpec } from "./http.ts";
import { WireError } from "../contracts/v2/wire.ts";

/** Remote mutations are replay-safe only when their identical domain body is reused. */
export const remotePlaybackOperations = {
    operate: (body: RemoteTransportRequest): RequestSpec<RemoteSnapshot> => ({
        method: "POST",
        path: "/playback/remote/operations",
        retry: "never",
        replayAfterRefresh: true,
        body,
        decode: value => {
            const snapshot = decodeRemoteSnapshot(value);
            if (!snapshot.operations.some(operation => operation.id === body.id)) throw new WireError("remote_snapshot.operations", "the requested operation");
            return snapshot;
        },
    }),
    sync: (body: RemoteSyncRequest): RequestSpec<RemoteSnapshot> => ({
        method: "POST",
        path: "/playback/remote/sync",
        retry: "never",
        replayAfterRefresh: true,
        timeoutMs: Math.max(20_000, (body.wait_ms ?? 0) + 5_000),
        body: body as unknown as JsonBody,
        decode: decodeRemoteSnapshot,
    }),
    response: (body: RemoteResponseRequest): RequestSpec<RemoteSnapshot> => ({
        method: "POST",
        path: "/playback/remote/responses",
        retry: "never",
        replayAfterRefresh: true,
        body: body as unknown as JsonBody,
        decode: decodeRemoteSnapshot,
    }),
};
