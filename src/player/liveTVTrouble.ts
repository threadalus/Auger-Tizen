import { ApiError } from "../api/errors.ts";
import type { LiveRefusal } from "../contracts/v2/liveTV.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { SessionError } from "../session/session.ts";

const limits = new Map<string, MessageKey>([
    ["source", "tv.live.refused.limit.source"],
    ["server", "tv.live.refused.limit.server"],
    ["account", "tv.live.refused.limit.account"],
    ["conversion_off", "tv.live.refused.limit.conversion_off"],
    ["conversion_limit", "tv.live.refused.limit.conversion_limit"],
    ["conversion_too_slow", "player.subtitleSync.failureUnavailable"],
]);

const refusals = new Map<string, MessageKey>([
    ["permission_denied", "error.permission_denied"],
    ["tv_unsupported_source", "error.tv_unsupported_source"],
    ["tv_source_refused", "error.tv_source_refused"],
    ["tv_stream_stopped", "tv.live.ended.stoppedByAdmin"],
    ["not_found", "tv.player.channelGone.body"],
    ["capability_unsupported", "error.capability_unsupported"],
    ["capability_disabled", "error.capability_disabled"],
    ["capability_not_configured", "error.capability_not_configured"],
    ["installation_changed", "error.installation_changed"],
    ["idempotency_conflict", "error.idempotency_conflict"],
    ["conflict", "error.conflict"],
    ["tv_session_ended", "tv.live.ended.title"],
    ["validation_failed", "error.validation_failed"],
    ["profile_verification_required", "error.profile_verification_required"],
    ["authentication_required", "error.authentication_required"],
    ["rate_limited", "error.rate_limited"],
]);

const ends = new Map<string, MessageKey>([
    ["stopped", "tv.live.ended.stopped"],
    ["stopped_by_admin", "tv.live.ended.stoppedByAdmin"],
    ["access_changed", "tv.live.ended.access"],
    ["profile_changed", "tv.live.ended.signedOut"],
    ["signed_out", "tv.live.ended.signedOut"],
    ["replaced", "tv.live.ended.replaced"],
    ["repeating_clip", "tv.live.ended.repeatingClip"],
    ["unsupported_source", "error.tv_unsupported_source"],
    ["outranked", "tv.live.refused.limit.source"],
]);

export interface LiveTrouble {
    readonly message: MessageKey;
    readonly retry?: "source" | "network";
    readonly wait?: number | undefined;
}

export function refusal({ type, code, retryAfterSeconds }: LiveRefusal): LiveTrouble {
    if (type === "tv_stream_limit_reached") return { message: limits.get(code ?? "") ?? "tv.live.refused.limit.title" };
    if (type === "dependency_unavailable") {
        if (code === "repeating_clip") return { message: "tv.live.ended.repeatingClip" };
        return { message: "tv.live.refused.unavailable.title", retry: "source", wait: retryAfterSeconds };
    }
    return { message: refusals.get(type) ?? "tv.live.refused.error.body" };
}

export function failure(error: unknown): LiveTrouble {
    if (error instanceof ApiError) {
        const f = error.failure;
        if (f.kind === "problem") return refusal({ type: f.problem.id, code: f.problem.errors[0]?.code, retryAfterSeconds: f.retryAfterSeconds });
        if (f.kind === "network" || f.kind === "timeout" || (f.kind === "http" && f.status >= 500 && f.status !== 501)) {
            return { message: "tv.live.refused.unreachable.title", retry: "network", wait: error.retryAfterSeconds };
        }
        if (error.status === 403) return { message: "error.permission_denied" };
        if (error.status === 404) return { message: "tv.player.channelGone.body" };
        if (error.status === 501) return { message: "error.capability_unsupported" };
    }
    if (error instanceof SessionError && error.reason === "unavailable") {
        return { message: "tv.live.refused.unreachable.title", retry: "network", wait: error.retryAfterSeconds };
    }
    if (error instanceof SessionError) return { message: "tv.live.ended.signedOut" };
    return { message: "tv.live.refused.error.body" };
}

export function endReason(reason: string | undefined): LiveTrouble {
    switch (reason) {
        case "ingest_ended":
        case "upstream_lost": return { message: "tv.live.refused.unavailable.title", retry: "source" };
        case "server_stopping": return { message: "player.notice.serverRestartingTitle", retry: "network" };
        // A Server that gives no reason has only lost the session (LiveTVStreamController.ended).
        case undefined:
        case "expired":
        case "source_changed": return { message: "tv.live.reconnecting", retry: "network" };
        default: return { message: ends.get(reason ?? "") ?? "tv.live.ended.title" };
    }
}

// LiveTVMessage.stopped at 9cf66a72. A viewer can retry a stream limit
// even though the player must never retry that refusal on a timer.
export function liveCard(message: MessageKey, waiting: boolean): { title: MessageKey; detail?: MessageKey; canRetry: boolean } {
    if (waiting) {
        return message === "tv.live.refused.unavailable.title"
            ? { title: message, detail: "tv.live.refused.unavailable.body", canRetry: false }
            : { title: message, canRetry: false };
    }
    switch (message) {
        case "tv.live.refused.limit.conversion_off":
        case "error.tv_source_refused":
            return { title: "tv.live.refused.unsupported.title", detail: message, canRetry: false };
        case "error.tv_unsupported_source":
            return { title: "tv.live.refused.unsupported.title", detail: "tv.live.refused.unsupported.body", canRetry: false };
        case "tv.live.refused.limit.account":
        case "tv.live.refused.limit.server":
        case "tv.live.refused.limit.source":
        case "tv.live.refused.limit.conversion_limit":
            return { title: "tv.live.refused.limit.title", detail: message, canRetry: true };
        case "tv.live.refused.limit.title":
            return { title: message, detail: "tv.live.refused.limit.unknown", canRetry: true };
        case "tv.live.ended.repeatingClip":
            return { title: "tv.live.refused.repeatingClip.title", detail: message, canRetry: true };
        case "tv.live.refused.unavailable.title":
            return { title: message, detail: "tv.live.refused.unavailable.gaveUp", canRetry: true };
        case "tv.live.refused.unreachable.title":
        case "tv.live.reconnecting":
        case "player.notice.serverRestartingTitle":
            return { title: "tv.live.refused.unreachable.title", detail: "tv.live.refused.unreachable.gaveUp", canRetry: true };
        case "tv.player.channelGone.body":
            return { title: "tv.player.channelGone.title", detail: message, canRetry: false };
        case "tv.live.ended.access":
        case "tv.live.ended.signedOut":
            return { title: "tv.live.ended.title", detail: message, canRetry: false };
        case "tv.live.ended.stopped":
        case "tv.live.ended.stoppedByAdmin":
        case "tv.live.ended.replaced":
            return { title: "tv.live.ended.title", detail: message, canRetry: true };
        case "tv.live.ended.title":
            return { title: message, detail: "tv.live.ended.stopped", canRetry: true };
        case "tv.live.refused.error.body":
        case "error.conflict":
        case "error.idempotency_conflict":
        case "error.rate_limited":
        case "player.subtitleSync.failureUnavailable":
        case "player.error.couldNotStart":
            return { title: "tv.live.refused.error.title", detail: message, canRetry: true };
        default:
            return { title: message, canRetry: false };
    }
}
