import { boolean, nonEmptyString, object, optionalString, WireError } from "./wire.ts";

/** The server's TV-shaped remote platform value is `roku`, so Auger uses it for Samsung TVs. */
export const REMOTE_PLATFORM = "roku" as const;
export type RemotePlatform = "ios" | "android" | "tvos" | "android_tv" | "roku" | "unknown";
export type RemoteOperationAction = "launch" | "move" | "add" | "remove" | "only" | "stop_all" | "play" | "pause" | "seek" | "next" | "save_group" | "delete_group" | "unknown";
export type RemoteCommandAction = "offer" | "start" | "restore" | "yield" | "stop" | "play" | "pause" | "seek" | "next" | "unknown";
export type RemoteResponseResult = "ready" | "declined" | "failed" | "ended" | "started" | "applied";

export interface RemoteDevice {
    readonly id: string;
    readonly name: string;
    readonly platform: RemotePlatform;
    readonly sessionId: string | undefined;
    readonly contentId: string | undefined;
    readonly fileId: string | undefined;
    readonly position: number;
    readonly paused: boolean;
    readonly groupId: string | undefined;
    readonly leader: boolean;
    readonly audioTrackId: string | undefined;
    readonly subtitleTrackId: string | undefined;
    readonly subtitlesOff: boolean | undefined;
}

export interface RemoteGroup {
    readonly id: string;
    readonly name: string;
    readonly deviceIds: readonly string[];
}

export interface RemoteOperation {
    readonly id: string;
    readonly action: RemoteOperationAction;
    readonly status: string;
    readonly reason: string | undefined;
    readonly skipped: readonly string[];
}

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

export interface RemoteSnapshot {
    readonly selfId: string;
    readonly revision: number;
    readonly serverMs: number;
    readonly devices: readonly RemoteDevice[];
    readonly groups: readonly RemoteGroup[];
    readonly commands: readonly RemoteCommand[];
    readonly operations: readonly RemoteOperation[];
}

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

export interface RemoteOperationRequest {
    readonly id: string;
    readonly action: Exclude<RemoteOperationAction, "unknown" | "next">;
    readonly source_id?: string;
    readonly session_id?: string;
    readonly target_ids?: readonly string[];
    readonly position?: number;
    readonly content_id?: string;
    readonly file_id?: string;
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

const PLATFORM_VALUES = ["ios", "android", "tvos", "android_tv", "roku"] as const;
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

function strings(value: unknown, path: string): readonly string[] {
    if (!Array.isArray(value)) throw new WireError(path, "an array of strings");
    return value.map((entry, index) => {
        if (typeof entry !== "string") throw new WireError(`${path}[${index}]`, "a string");
        return entry;
    });
}

function decodeDevice(value: unknown, index: number): RemoteDevice {
    const path = `remote_snapshot.devices[${index}]`;
    const obj = object(value, path);
    const platform = unknownOr(optionalString(obj, "platform", path), PLATFORM_VALUES);
    return {
        id: nonEmptyString(obj, "id", path),
        name: nonEmptyString(obj, "name", path),
        platform,
        sessionId: optionalText(obj, "session_id", path),
        contentId: optionalText(obj, "content_id", path),
        fileId: optionalText(obj, "file_id", path),
        position: nonnegativeNumber(obj, "position", path)!,
        paused: boolean(obj, "paused", path),
        groupId: optionalText(obj, "group_id", path),
        leader: boolean(obj, "leader", path),
        audioTrackId: optionalText(obj, "audio_track_id", path),
        subtitleTrackId: optionalText(obj, "subtitle_track_id", path),
        subtitlesOff: optionalBoolean(obj, "subtitles_off", path),
    };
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

export function decodeRemoteSnapshot(value: unknown): RemoteSnapshot {
    const path = "remote_snapshot";
    const obj = object(value, path);
    const rawDevices = obj.devices;
    const rawGroups = obj.groups;
    const rawCommands = obj.commands;
    const rawOperations = obj.operations;
    if (!Array.isArray(rawDevices) || !Array.isArray(rawGroups) || !Array.isArray(rawCommands) || !Array.isArray(rawOperations)) {
        throw new WireError(path, "devices, groups, commands and operations arrays");
    }
    return {
        selfId: nonEmptyString(obj, "self_id", path),
        revision: nonnegativeNumber(obj, "revision", path)!,
        serverMs: nonnegativeNumber(obj, "server_ms", path)!,
        devices: rawDevices.map(decodeDevice),
        groups: rawGroups.map((value, index) => {
            const groupPath = `${path}.groups[${index}]`;
            const group = object(value, groupPath);
            return { id: nonEmptyString(group, "id", groupPath), name: nonEmptyString(group, "name", groupPath), deviceIds: strings(group.device_ids, `${groupPath}.device_ids`) };
        }),
        commands: rawCommands.map(decodeCommand),
        operations: rawOperations.map((value, index) => {
            const operationPath = `${path}.operations[${index}]`;
            const operation = object(value, operationPath);
            return {
                id: nonEmptyString(operation, "id", operationPath),
                action: unknownOr(optionalString(operation, "action", operationPath), OPERATION_VALUES),
                status: nonEmptyString(operation, "status", operationPath),
                reason: optionalText(operation, "reason", operationPath),
                skipped: operation.skipped === undefined ? [] : strings(operation.skipped, `${operationPath}.skipped`),
            };
        }),
    };
}
