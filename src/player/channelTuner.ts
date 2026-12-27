import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import type { LiveTVChannel, LiveTVProgram, LiveTVTune } from "../contracts/v2/liveTV.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { failure } from "./liveTVTrouble.ts";
import type { NativeSession } from "../session/session.ts";
import type { PlayRequest } from "./controller.ts";

type Scheduled = { readonly kind: "scheduled"; readonly program: LiveTVProgram; readonly request: PlayRequest };
export type TuneState = Scheduled | { readonly kind: "live"; readonly program: LiveTVProgram | undefined } | { readonly kind: "refused"; readonly message: MessageKey } | { readonly kind: "tuning" | "between" | "offAir" | "gone" | "unreachable" };
const retries = [2, 5, 15, 30, 60];

// ChannelTuner.swift at 39fedb94. The object handed to the player identifies one
// airing. A late end from the previous file cannot advance its successor.
export class ChannelTuner {
    private readonly session: NativeSession;
    private readonly clock: Clock;
    private readonly show: (state: TuneState) => void;
    private readonly authority: AbortSignal;
    private active: AbortController | undefined;
    private cancel: (() => void) | undefined;
    private channel: LiveTVChannel | undefined;
    private current: Scheduled | undefined;
    private finished = false;
    private asking = false;
    private deadline = 0;
    private errors = 0;

    constructor(session: NativeSession, clock: Clock, show: (state: TuneState) => void) {
        this.session = session;
        this.clock = clock;
        this.show = show;
        this.authority = session.authoritySignal;
    }

    start(channel: LiveTVChannel): void {
        this.stop();
        if (this.authority.aborted) return;
        this.authority.addEventListener("abort", this.stop, { once: true });
        this.active = new AbortController();
        this.channel = channel;
        this.show({ kind: "tuning" });
        if (channel.unplayable) this.show({ kind: "refused", message: "tv.live.unplayable" });
        else void this.ask();
    }

    readonly stop = (): void => {
        this.authority.removeEventListener("abort", this.stop);
        this.active?.abort();
        this.active = undefined;
        this.cancel?.();
        this.channel = undefined;
        this.current = undefined;
        this.finished = this.asking = false;
        this.errors = 0;
    };

    ended(play: Scheduled): void {
        if (play !== this.current || this.finished) return;
        this.finished = true;
        if (this.asking) return;
        const remaining = this.deadline - this.clock.now();
        if (remaining <= 0) void this.ask();
        else if (remaining > 3000) this.show({ kind: "between" });
    }

    private schedule(ms: number): void {
        this.cancel?.();
        this.deadline = this.clock.now() + ms;
        const arm = (): void => {
            const left = this.deadline - this.clock.now();
            if (left <= 0) void this.ask();
            else this.cancel = this.clock.schedule(arm, Math.min(left, 30000));
        };
        arm();
    }

    private async ask(): Promise<void> {
        const channel = this.channel;
        const signal = this.active?.signal;
        if (!signal || !channel || this.asking) return;
        this.asking = true;
        this.cancel?.();
        let answer: LiveTVTune;
        try {
            answer = await this.session.call({ ...liveTV.tune(channel.id), profileScoped: true, signal });
        } catch (error) {
            if (signal.aborted) return;
            this.asking = false;
            if (error instanceof ApiError && error.problemId === "tv_stream_limit_reached") {
                this.current = undefined;
                this.show({ kind: "refused", message: failure(error).message });
                return;
            }
            if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
                this.current = undefined;
                this.show({ kind: "gone" });
                return;
            }
            if (!this.current || this.finished) this.show({ kind: "unreachable" });
            this.schedule(1000 * retries[Math.min(this.errors++, retries.length - 1)]!);
            return;
        }
        if (signal.aborted) return;
        this.asking = false;
        this.errors = 0;
        if (answer.mode !== channel.mode) {
            this.current = undefined;
            this.show({ kind: "gone" });
            return;
        }
        if (answer.status === "session_required") {
            this.show({ kind: "live", program: answer.program });
            return;
        }
        if (answer.status === "unavailable") {
            this.current = undefined;
            this.show({ kind: "offAir" });
            this.schedule(1000 * Math.min(300, Math.max(1, answer.retryAfterSeconds ?? 300)));
            return;
        }
        this.schedule(Math.max(1000, answer.slotEndAt - answer.serverTime + 400));
        if (this.current?.program.id === answer.program.id && this.current.request.fileId === answer.fileId) {
            if (this.finished) this.show({ kind: "between" });
            return;
        }
        this.finished = false;
        this.current = {
            kind: "scheduled", program: answer.program,
            request: {
                fileId: answer.fileId, contentId: answer.mediaItemId, title: answer.program.title,
                startSeconds: answer.startPositionSeconds, tvReceivedAt: this.clock.now(), allowAlternateVersions: false,
            },
        };
        this.show(this.current);
    }
}
