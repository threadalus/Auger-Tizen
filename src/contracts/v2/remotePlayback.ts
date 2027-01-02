import { boolean, nonEmptyString, object, optionalString, WireError } from "./wire.ts";

/** The server's TV-shaped remote platform value is `roku`, so Auger uses it for Samsung TVs. */
export const REMOTE_PLATFORM = "roku" as const;
export type RemoteOperationAction = "launch" | "move" | "add" | "remove" | "only" | "stop_all" | "play" | "pause" | "seek" | "next" | "save_group" | "delete_group" | "unknown";
export type RemoteCommandAction = "offer" | "start" | "restore" | "yield" | "stop" | "play" | "pause" | "seek" | "next" | "unknown";
export type RemoteResponseResult = "ready" | "declined" | "failed" | "ended" | "started" | "applied";

export interface RemoteCommand {
    readonly id: string;
    readonly operationId: string;
    readonly operationAction: RemoteOperationAction;
    readonly action: RemoteCommandAction;
    readonly playbackAttemptId: string | undefined;
    readonly sessionId: string | undefined;
    readonly contentId: string | undefined;
    readonly fileId: string | undefined;
    readonly position: number | undefined;
    readonly paused: boolean | undefined;
    readonly audioTrackId: string | undefined;
    readonly subtitleTrackId: string | undefined;
    readonly subtitlesOff: boolean | undefined;
    readonly executeAtMs: number | undefined;
    readonly expiresAtMs: number;
    readonly sourceName: string | undefined;
    readonly requestedBy: string | undefined;
    readonly requestedByName: string | undefined;
}

/** Another screen, or this one, as far as playing in step needs it. */
export interface RemoteDevice {
    readonly id: string;
    readonly name?: string;
    readonly sessionId?: string;
    readonly groupId: string | undefined;
    readonly leader: boolean;
    readonly contentId: string | undefined;
    readonly fileId: string | undefined;
    /** Where it is at the snapshot's `serverMs`. */
    readonly position: number;
    readonly paused: boolean;
}

export interface RemoteSnapshot {
    readonly selfId: string | undefined;
    readonly devices: readonly RemoteDevice[];
    readonly revision: number;
    readonly serverMs: number;
    readonly commands: readonly RemoteCommand[];
    readonly operations: readonly { readonly id: string; readonly status: string; readonly reason: string | undefined }[];
}

export type RemoteTransportRequest = {
    readonly id: string;
    readonly source_id: string;
    readonly session_id: string;
} & ({ readonly action: "pause" | "play" } | { readonly action: "seek"; readonly position: number });

export interface RemoteSyncRequest {
    readonly name: string;
    readonly platform: typeof REMOTE_PLATFORM;
    readonly revision?: number;
    readonly wait_ms?: number;
    readonly features?: readonly string[];
    readonly session_id?: string;
    readonly content_id?: string;
    readonly position?: number;
    readonly sampled_at_ms?: number;
    readonly paused?: boolean;
    readonly audio_track_id?: string;
    readonly subtitle_track_id?: string;
    readonly subtitles_off?: boolean;
}

export interface RemoteResponseRequest {
    readonly command_id: string;
    readonly result: RemoteResponseResult;
    readonly position?: number;
    readonly sampled_at_ms?: number;
    readonly session_id?: string;
}

const OPERATION_VALUES = ["launch", "move", "add", "remove", "only", "stop_all", "play", "pause", "seek", "next", "save_group", "delete_group"] as const;
const COMMAND_VALUES = ["offer", "start", "restore", "yield", "stop", "play", "pause", "seek", "next"] as const;

function number(obj: Record<string, unknown>, key: string, path: string, required = true): number | undefined {
    const value = obj[key];
    if (value === undefined && !required) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value)) throw new WireError(`${path}.${key}`, "a finite number");
    return value;
}

function nonnegativeNumber(obj: Record<string, unknown>, key: string, path: string, required = true): number | undefined {
    const value = number(obj, key, path, required);
    if (value !== undefined && value < 0) throw new WireError(`${path}.${key}`, "a nonnegative number");
    return value;
}

function optionalBoolean(obj: Record<string, unknown>, key: string, path: string): boolean | undefined {
    return obj[key] === undefined || obj[key] === null ? undefined : boolean(obj, key, path);
}

function optionalNumber(obj: Record<string, unknown>, key: string, path: string): number | undefined {
    return obj[key] === undefined || obj[key] === null ? undefined : nonnegativeNumber(obj, key, path, true);
}

function optionalText(obj: Record<string, unknown>, key: string, path: string): string | undefined {
    return obj[key] === undefined || obj[key] === null ? undefined : optionalString(obj, key, path);
}

function unknownOr<T extends string>(raw: string | undefined, values: readonly T[]): T | "unknown" {
    return raw !== undefined && (values as readonly string[]).includes(raw) ? raw as T : "unknown";
}

function decodeCommand(value: unknown, index: number): RemoteCommand {
    const path = `remote_snapshot.commands[${index}]`;
    const obj = object(value, path);
    return {
        id: nonEmptyString(obj, "id", path),
        operationId: nonEmptyString(obj, "operation_id", path),
        operationAction: unknownOr(optionalString(obj, "operation_action", path), OPERATION_VALUES),
        action: unknownOr(optionalString(obj, "action", path), COMMAND_VALUES),
        playbackAttemptId: optionalText(obj, "playback_attempt_id", path),
        sessionId: optionalText(obj, "session_id", path),
        contentId: optionalText(obj, "content_id", path),
        fileId: optionalText(obj, "file_id", path),
        position: optionalNumber(obj, "position", path),
        paused: optionalBoolean(obj, "paused", path),
        audioTrackId: optionalText(obj, "audio_track_id", path),
        subtitleTrackId: optionalText(obj, "subtitle_track_id", path),
        subtitlesOff: optionalBoolean(obj, "subtitles_off", path),
        executeAtMs: optionalNumber(obj, "execute_at_ms", path),
        expiresAtMs: nonnegativeNumber(obj, "expires_at_ms", path)!,
        sourceName: optionalText(obj, "source_name", path),
        requestedBy: optionalText(obj, "requested_by", path),
        requestedByName: optionalText(obj, "requested_by_name", path),
    };
}

/** Lenient, unlike a command: one odd device must not cost the commands beside it. */
function decodeDevices(value: unknown): readonly RemoteDevice[] {
    if (!Array.isArray(value)) return [];
    const text = (field: unknown): string | undefined => typeof field === "string" && field !== "" ? field : undefined;
    return value.flatMap((entry: unknown) => {
        if (typeof entry !== "object" || entry === null) return [];
        const device = entry as Record<string, unknown>;
        const id = text(device.id);
        const sessionId = text(device.session_id), name = text(device.name);
        const position = device.position;
        // A leader at a made-up 0 would send this TV back to the start.
        if (id === undefined || typeof position !== "number" || !Number.isFinite(position) || position < 0) return [];
        return [{
            id, ...(name === undefined ? {} : { name }), ...(sessionId === undefined ? {} : { sessionId }), groupId: text(device.group_id), leader: device.leader === true, contentId: text(device.content_id), fileId: text(device.file_id),
            position, paused: device.paused === true,
        }];
    });
}

/** Only the live devices, commands and results for this viewer. */
export function decodeRemoteSnapshot(value: unknown): RemoteSnapshot {
    const path = "remote_snapshot";
    const obj = object(value, path);
    if (!Array.isArray(obj.commands)) throw new WireError(`${path}.commands`, "an array");
    return {
        selfId: typeof obj.self_id === "string" ? obj.self_id : undefined,
        devices: decodeDevices(obj.devices),
        revision: nonnegativeNumber(obj, "revision", path)!,
        serverMs: nonnegativeNumber(obj, "server_ms", path)!,
        commands: obj.commands.map(decodeCommand),
        operations: Array.isArray(obj.operations) ? obj.operations.map((value: unknown, index: number) => {
            const at = `${path}.operations[${index}]`;
            const operation = object(value, at);
            return { id: nonEmptyString(operation, "id", at), status: nonEmptyString(operation, "status", at), reason: optionalText(operation, "reason", at) };
        }) : [],
    };
}
