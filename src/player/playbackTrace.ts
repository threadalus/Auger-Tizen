// What one playback attempt reached and where it first failed, kept for incident reports.
import { ApiError } from "../api/errors.ts";
import type { PlaybackPlan, ReplanOperation } from "../contracts/v2/playback.ts";
import type { AudioFormatEvidence, CaptionLoadState, MediaFailure, MediaFailureStage, MediaSwitchEvidence, PlaybackAttemptTrace, PlaybackStage, PlaybackTraceFailure, TraceStepResult } from "../diagnosticsIncident.ts";
import type { Attempt } from "./attempt.ts";
import type { HdrProbe } from "./capabilities.ts";
import type { RecoveryVerdict } from "./playbackRecovery.ts";

/** Mutable per-attempt trace; `incidentTrace()` publishes a read-only copy. */
export interface AttemptTrace {
    readonly seq: number;
    chain: number;
    /** The recovered chain as published at recovery; cleared when the next failure opens a chain. */
    frozen: PlaybackAttemptTrace | undefined;
    stage: PlaybackStage;
    done: PlaybackStage | undefined;
    first: PlaybackTraceFailure | undefined;
    http: number | undefined;
    decision: "adaptation_unavailable" | "unknown" | undefined;
    firstAvplay: string | undefined;
    lastAvplay: string | undefined;
    resends: number;
    fallbacks: number;
    reconnects: number;
    opened: boolean;
    shown: boolean;
    recovered: boolean;
    exhausted: boolean;
    timedOut: boolean;
    settingsRead: boolean;
    hdrProbe: HdrProbe;
    /** The latest plan this attempt received, recorded before any check can refuse it. */
    received: PlaybackPlan | undefined;
    /** A buffering-quality replan is in flight. */
    buffering: boolean;
    readonly steps: string[];
    /** Audio and subtitle evidence (#874); a recovered chain's freeze never holds it. */
    readonly media: MediaTrace;
}

export interface MediaTrace {
    load: CaptionLoadState;
    switch: MediaSwitchEvidence | undefined;
    failure: MediaFailure | undefined;
    failures: number;
    observed: AudioFormatEvidence | undefined;
    /** The transport `observed` was read from. */
    observedFor: string | undefined;
}

export const MAX_TRACE_STEPS = 24;

export const REPLAN_STAGES: Readonly<Record<ReplanOperation, PlaybackStage>> = {
    failure_recovery: "recovery",
    seek_reanchor: "seek_reanchor",
    track_change: "track_change",
    quality_change: "quality_change",
};

export function newTrace(seq: number): AttemptTrace {
    return {
        seq, chain: 0, frozen: undefined, stage: "capabilities", done: undefined, first: undefined, http: undefined, decision: undefined,
        firstAvplay: undefined, lastAvplay: undefined, resends: 0, fallbacks: 0, reconnects: 0, opened: false, shown: false, recovered: false,
        exhausted: false, timedOut: false, settingsRead: false, hdrProbe: "unavailable", received: undefined, buffering: false, steps: [],
        media: { load: "not_needed", switch: undefined, failure: undefined, failures: 0, observed: undefined, observedFor: undefined },
    };
}

export function requestSwitch(attempt: Attempt, kind: "audio" | "subtitle"): void {
    attempt.trace.media.switch = { kind, result: "pending" };
}

/** Numbers a definite audio/subtitle failure and adds its step, leaving the playback stage and first failure alone. */
export function mediaFailed(attempt: Attempt, stage: MediaFailureStage, out: MediaFailure["out"], code: string | undefined, http: number | undefined, network: boolean): void {
    const trace = attempt.trace;
    trace.media.failures++;
    trace.media.failure = { n: trace.media.failures, stage, out, code, http, network };
    const result: TraceStepResult = out === "failed" ? "fail" : out === "refused" ? "refused" : "fallback";
    trace.steps.push(code === undefined ? `${stage}:${result}` : `${stage}:${result}:${code}`);
    if (trace.steps.length > MAX_TRACE_STEPS) trace.steps.splice(0, trace.steps.length - MAX_TRACE_STEPS);
}

/** `fallback`: the sidecar failed and AVPlay draws the embedded track instead. */
export function captionLoadFailed(attempt: Attempt, load: "failed" | "fallback", cause: Pick<MediaFailure, "http" | "network">): void {
    attempt.trace.media.load = load;
    mediaFailed(attempt, "caption_load", load === "failed" ? "failed" : "recovered", "caption_load_failed", cause.http, cause.network);
}

/** A failure after a recovery is independent of it: it opens the next chain, leaving the recovered one as published. */
export function nextChain(trace: AttemptTrace): void {
    if (!trace.recovered) return;
    trace.chain++;
    trace.frozen = undefined;
    trace.recovered = false;
    trace.exhausted = false;
    trace.timedOut = false;
    trace.first = undefined;
    trace.http = undefined;
    trace.decision = undefined;
    trace.firstAvplay = undefined;
    trace.lastAvplay = undefined;
    trace.resends = 0;
    trace.fallbacks = 0;
    trace.reconnects = 0;
}

export function traceStep(trace: AttemptTrace, result: TraceStepResult, code?: string): void {
    trace.steps.push(code === undefined ? `${trace.stage}:${result}` : `${trace.stage}:${result}:${code}`);
    if (trace.steps.length > MAX_TRACE_STEPS) trace.steps.splice(0, trace.steps.length - MAX_TRACE_STEPS);
}

export function enterStage(trace: AttemptTrace, stage: PlaybackStage): void {
    trace.stage = stage;
}

export function reachedStage(trace: AttemptTrace, stage: PlaybackStage): void {
    trace.done = stage;
    traceStep(trace, "ok");
}

/** Records the step and, once per chain, the first causally relevant failure. A recovery attempt clears the HTTP status, so only the ending failure's own status is final. */
export function traceFailure(trace: AttemptTrace, result: TraceStepResult, code?: string): void {
    nextChain(trace);
    // A playable start response settled its retries. A later stage owns its own failure.
    if (trace.first?.stage === "start" && trace.stage !== "start" && trace.resends > 0) {
        trace.first = undefined;
        trace.resends = 0;
        trace.steps.length = 0;
    }
    if (result === "fallback") clearRecoveryError(trace);
    if (trace.first === undefined) trace.first = { stage: trace.stage, ...(result === "end" ? {} : { code }), buffering: trace.buffering };
    traceStep(trace, result, code);
}

/** Returns true when this playing state recovers the chain's failure. */
export function tracePlaying(trace: AttemptTrace): boolean {
    trace.shown = true;
    trace.buffering = false;
    enterStage(trace, "playing");
    if (trace.first !== undefined && !trace.recovered) {
        trace.recovered = true;
        traceStep(trace, "recovered");
        return true;
    }
    reachedStage(trace, "playing");
    return false;
}

export function noteAvplay(attempt: Attempt, code: string): void {
    attempt.lastAvplayError = code;
    nextChain(attempt.trace);
    attempt.trace.firstAvplay ??= code;
    attempt.trace.lastAvplay = code;
}

export function clearRecoveryError(trace: AttemptTrace): void {
    trace.http = undefined;
    trace.timedOut = false;
}

export function beginReconnectAttempt(trace: AttemptTrace): void {
    enterStage(trace, "reconnect");
    clearRecoveryError(trace);
}

export function traceUniqueStep(trace: AttemptTrace, result: TraceStepResult, code?: string): void {
    const step = code === undefined ? `${trace.stage}:${result}` : `${trace.stage}:${result}:${code}`;
    if (trace.steps[trace.steps.length - 1] !== step) traceStep(trace, result, code);
}

export function recordReconnectError(trace: AttemptTrace, error: unknown, verdict: RecoveryVerdict): void {
    noteApiError(trace, error);
    if (verdict.kind === "retry") {
        const code = httpCode(error) ?? (error instanceof ApiError && error.failure.kind === "timeout" ? "no_response" : undefined);
        if (code !== undefined) traceUniqueStep(trace, "retry", code);
    }
}

/** Keeps only an HTTP status or timeout observed on the failing request; clears stale failure state from earlier attempts. */
export function noteApiError(trace: AttemptTrace, error: unknown): void {
    nextChain(trace);
    trace.http = error instanceof ApiError ? error.status : undefined;
    trace.timedOut = error instanceof ApiError && error.failure.kind === "timeout";
}

export function httpCode(error: unknown): string | undefined {
    return error instanceof ApiError && error.status !== undefined ? `http_${error.status}` : undefined;
}
