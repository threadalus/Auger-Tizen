import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { liveTV, type PreparedChannelFile } from "../api/liveTVOperations.ts";
import type { LiveTVChannel, LiveTVProgram, LiveTVTune } from "../contracts/v2/liveTV.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { failure } from "./liveTVTrouble.ts";
import type { NativeSession } from "../session/session.ts";
import type { PlayRequest } from "./controller.ts";

type Scheduled = {
    readonly kind: "scheduled";
    readonly program: LiveTVProgram;
    readonly request: PlayRequest & { tvPosition: { seconds: number; receivedAt: number } };
    slotEndAt: number;
    endsOnDevice: number;
};
type Preload = { readonly program: LiveTVProgram; readonly read: AbortController; detail?: PreparedChannelFile };
export type TuneState = Scheduled | { readonly kind: "live"; readonly program: LiveTVProgram | undefined } | { readonly kind: "refused"; readonly message: MessageKey } | { readonly kind: "tuning" | "between" | "offAir" | "gone" | "unreachable" };
const retries = [2, 5, 15, 30, 60];

function sameAiring(target: LiveTVProgram, program: LiveTVProgram, mediaItemId = program.mediaItemId, endAt = program.endAt): boolean {
    return program.listing !== "none" && target.channelId === program.channelId && target.id === program.id &&
        target.mediaItemId === mediaItemId && target.startAt === program.startAt && target.endAt === endAt;
}

function confirmedWatch(preload: Preload | undefined, tune: Extract<LiveTVTune, { status: "on_air" }>, signal: AbortSignal): PlayRequest["tvWatch"] {
    if (!preload?.detail || !sameAiring(preload.program, tune.program, tune.mediaItemId, tune.slotEndAt)) return;
    return () => {
        const detail = preload.detail;
        delete preload.detail;
        return signal.aborted ? undefined : detail;
    };
}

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
    private next: LiveTVProgram | undefined;
    private preload: Preload | undefined;
    private cancelPrepare: (() => void) | undefined;
    private finished = false;
    private asking = false;
    private askAgain = false;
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
        this.cancelPreload();
        this.next = undefined;
        this.channel = undefined;
        this.current = undefined;
        this.finished = this.asking = this.askAgain = false;
        this.errors = 0;
    };

    // LiveChannelSession.schedulePreload at a346f571. The 400 ms tune slack
    // belongs to the retune, never to the eight-second preparation window.
    readonly prepareNext = (next: LiveTVProgram | undefined): void => {
        this.next = next;
        const play = this.current;
        // On Now can roll forward before the tune confirms the prepared airing.
        if (!play || this.clock.now() >= play.endsOnDevice) return;
        if (this.preload && next && sameAiring(this.preload.program, next)) return;
        this.cancelPreload();
        const id = next?.mediaItemId;
        if (!next || !id?.trim() || next.listing === "none" ||
            next.channelId !== this.channel?.id || next.startAt !== play.slotEndAt ||
            next.id === play.program.id || id === play.request.contentId) return;
        const start = () => {
            if (!this.session.activeProfile || this.clock.now() >= play.endsOnDevice) return;
            const preload: Preload = { program: next, read: new AbortController() };
            this.preload = preload;
            void this.session.call({ ...liveTV.prepareChannelFile(id), profileScoped: true, signal: preload.read.signal })
                .then(detail => { preload.detail = detail; }, () => {});
        };
        const delay = play.endsOnDevice - this.clock.now() - 8000;
        if (delay > 0) this.cancelPrepare = this.clock.schedule(start, delay);
        else start();
    };

    private cancelPreload(): void {
        this.cancelPrepare?.();
        this.cancelPrepare = undefined;
        this.preload?.read.abort();
        this.preload = undefined;
    }

    ended(play: Scheduled): void {
        if (play !== this.current || this.finished) return;
        this.finished = true;
        if (this.asking) return;
        const remaining = this.deadline - this.clock.now();
        if (remaining <= 0) void this.ask();
        else if (remaining > 3000) this.show({ kind: "between" });
    }

    verify(): void {
        if (this.channel?.mode !== "scheduled" || this.channel.unplayable) return;
        if (this.asking) this.askAgain = true;
        else if (this.cancel) void this.ask();
    }

    private schedule(ms: number): void {
        this.cancel?.();
        const start = this.clock.now();
        const elapsedStart = this.clock.monotonic?.();
        this.deadline = start + ms;
        const arm = (left: number): void => {
            const delay = Math.min(left, 30000);
            this.cancel = this.clock.schedule(() => {
                const now = this.clock.now();
                // A late timer advances both clocks. Only a wall-clock correction changes their difference.
                const elapsed = this.clock.monotonic?.();
                const shifted = elapsed !== undefined && elapsedStart !== undefined && Math.abs(now - start - (elapsed - elapsedStart)) > 1000;
                if (now >= this.deadline || shifted) void this.ask();
                else arm(this.deadline - now);
            }, delay);
        };
        arm(ms);
    }

    private async ask(): Promise<void> {
        const channel = this.channel;
        const signal = this.active?.signal;
        if (!signal || !channel || this.asking) return;
        this.asking = true;
        this.cancel?.();
        this.cancel = undefined;
        let answer: LiveTVTune;
        try {
            answer = await this.session.call({ ...liveTV.tune(channel.id), profileScoped: true, signal });
        } catch (error) {
            if (signal.aborted) return;
            this.cancelPreload();
            this.asking = false;
            this.askAgain = false;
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
        if (this.askAgain) {
            this.askAgain = false;
            return this.ask();
        }
        const preload = this.preload;
        this.errors = 0;
        if (answer.mode !== channel.mode) {
            this.cancelPreload();
            this.current = undefined;
            this.show({ kind: "gone" });
            return;
        }
        if (answer.status === "session_required") {
            this.show({ kind: "live", program: answer.program });
            return;
        }
        if (answer.status === "unavailable") {
            this.cancelPreload();
            this.current = undefined;
            this.show({ kind: "offAir" });
            this.schedule(1000 * Math.min(300, Math.max(1, answer.retryAfterSeconds ?? 300)));
            return;
        }
        this.schedule(Math.max(1000, answer.slotEndAt - answer.serverTime + 400));
        const received = this.clock.now();
        const endsOnDevice = received + (answer.slotEndAt - answer.serverTime);
        if (this.current?.program.id === answer.program.id && this.current.request.fileId === answer.fileId) {
            this.current.slotEndAt = answer.slotEndAt;
            this.current.endsOnDevice = endsOnDevice;
            this.current.request.tvPosition.seconds = answer.startPositionSeconds;
            this.current.request.tvPosition.receivedAt = received;
            if (this.finished) this.show({ kind: "between" });
            else this.prepareNext(this.next);
            return;
        }
        this.cancelPreload();
        this.finished = false;
        const tvWatch = confirmedWatch(preload, answer, signal);
        this.current = {
            kind: "scheduled", program: answer.program,
            slotEndAt: answer.slotEndAt, endsOnDevice,
            request: {
                fileId: answer.fileId, contentId: answer.mediaItemId, title: answer.program.title,
                ...(tvWatch && { tvWatch }),
                startSeconds: answer.startPositionSeconds, tvReceivedAt: received,
                tvPosition: { seconds: answer.startPositionSeconds, receivedAt: received },
            },
        };
        this.prepareNext(this.next);
        this.show(this.current);
    }
}
