// Connection-speed measurement: the accurate test behind Test speed and the quick automatic one.
// BandwidthProbe.swift:11-29, 83-226 at silo-apple 37650bd7.
// Window 0 is ramp-up and never counts. A settled rate is floor(bytes × 8 / ms)
// over the last complete windows after window 0: up to six (3 000 ms) accurate, two quick.

/** `PROBE_WINDOW_MS`. BandwidthProbe.swift:12. */
export const PROBE_WINDOW_MS = 500;
/** `ACCURATE_PROBE_BYTES`. BandwidthProbe.swift:19. */
export const ACCURATE_PROBE_BYTES = 1_000_000_000;
/** `ACCURATE_PROBE_MAX_MS`. BandwidthProbe.swift:20. */
export const ACCURATE_PROBE_MAX_MS = 10_000;
/** `ACCURATE_SETTLE_WINDOWS`. BandwidthProbe.swift:21. */
export const ACCURATE_SETTLE_WINDOWS = 6;
/** `PROBE_FIRST_BYTE_DEADLINE_MS`. BandwidthProbe.swift:24. */
export const PROBE_FIRST_BYTE_DEADLINE_MS = 10_000;
/** `MIN_PROBE_KBPS` / `MAX_PROBE_KBPS`. BandwidthProbe.swift:26-29. */
export const MIN_PROBE_KBPS = 100;
export const MAX_PROBE_KBPS = 1_000_000;

/** What one test downloads and when it stops. */
export interface ProbeMode {
    /** `size=` for the request. */
    readonly bytes: number;
    readonly maxMs: number;
    readonly settleWindows: number;
    /** The first window after window 0 that reaches this stops the test. */
    readonly targetKbps?: number;
}

export const ACCURATE_PROBE: ProbeMode = { bytes: ACCURATE_PROBE_BYTES, maxMs: ACCURATE_PROBE_MAX_MS, settleWindows: ACCURATE_SETTLE_WINDOWS };

/** `QUICK_PROBE_BYTES`, `QUICK_PROBE_MAX_MS`, `QUICK_SETTLE_WINDOWS`. BandwidthProbe.swift:15-17. The target is held to rates a report accepts. */
export function quickProbe(targetKbps?: number): ProbeMode {
    return {
        bytes: 100_000_000,
        maxMs: 3_000,
        settleWindows: 2,
        ...(targetKbps === undefined ? {} : { targetKbps: Math.min(Math.max(targetKbps, MIN_PROBE_KBPS), MAX_PROBE_KBPS) }),
    };
}

export interface ProbeMeterResult {
    readonly kbps: number;
    readonly lowerBound: boolean;
    readonly bytes: number;
    readonly durationMs: number;
}

/** Times one download. The clock is milliseconds after the first byte. */
export class ProbeMeter {
    private readonly mode: ProbeMode;
    /** The window that reached the target. */
    private targetWindow: number | undefined;
    private windowBytes: number[] = [];
    private receivedBytes = 0;
    private transferDidEnd = false;
    private closedWindows = 0;
    private stoppedAt: number | undefined;

    constructor(mode: ProbeMode = ACCURATE_PROBE) {
        this.mode = mode;
    }

    /** True once the test has stopped. Bytes after that do not count. */
    advance(t: number): boolean {
        if (this.stoppedAt !== undefined) return true;
        const { maxMs, targetKbps } = this.mode;
        const now = Math.min(t, maxMs);
        while ((this.closedWindows + 1) * PROBE_WINDOW_MS <= now) {
            const window = this.closedWindows;
            this.closedWindows += 1;
            if (window > 0 && targetKbps !== undefined && Math.floor(((this.windowBytes[window] ?? 0) * 8) / PROBE_WINDOW_MS) >= targetKbps) {
                this.targetWindow = window;
                this.stoppedAt = this.closedWindows * PROBE_WINDOW_MS;
                return true;
            }
        }
        if (t >= maxMs) {
            this.stoppedAt = maxMs;
            return true;
        }
        return false;
    }

    receive(bytes: number, t: number): void {
        if (this.advance(t)) return;
        const window = Math.floor(t / PROBE_WINDOW_MS);
        while (this.windowBytes.length <= window) this.windowBytes.push(0);
        const current = this.windowBytes[window] ?? 0;
        this.windowBytes[window] = current + bytes;
        this.receivedBytes += bytes;
    }

    /** A clean end. A window it cuts short does not count. */
    transferEnded(t: number): void {
        if (this.advance(t)) return;
        this.stoppedAt = t;
        this.transferDidEnd = true;
    }

    /** Undefined when the test measured nothing. BandwidthProbe.swift:181-199. */
    get result(): ProbeMeterResult | undefined {
        if (this.stoppedAt === undefined) return undefined;
        if (this.targetWindow !== undefined && this.mode.targetKbps !== undefined) {
            return { kbps: this.mode.targetKbps, lowerBound: true, bytes: this.windowBytes[this.targetWindow] ?? 0, durationMs: PROBE_WINDOW_MS };
        }
        const complete = this.closedWindows - 1;
        if (complete <= 0) return this.wholeTransfer();
        const count = Math.min(this.mode.settleWindows, complete);
        let bytes = 0;
        for (let window = this.closedWindows - count; window < this.closedWindows; window += 1) {
            bytes += this.windowBytes[window] ?? 0;
        }
        const durationMs = count * PROBE_WINDOW_MS;
        const kbps = Math.floor((bytes * 8) / durationMs);
        if (kbps < MIN_PROBE_KBPS) return undefined;
        if (kbps > MAX_PROBE_KBPS) return { kbps: MAX_PROBE_KBPS, lowerBound: true, bytes, durationMs };
        return { kbps, lowerBound: false, bytes, durationMs };
    }

    /**
     * Every requested byte arrived before a window after window 0 completed.
     * The ramp is inside the average, so the result is a lower bound: the target when the average reaches it.
     */
    private wholeTransfer(): ProbeMeterResult | undefined {
        if (!this.transferDidEnd || this.receivedBytes < this.mode.bytes) return undefined;
        const durationMs = this.stoppedAt;
        if (durationMs === undefined || durationMs <= 0) return undefined;
        const kbps = Math.floor((this.receivedBytes * 8) / durationMs);
        return {
            kbps: Math.min(kbps, this.mode.targetKbps ?? MAX_PROBE_KBPS),
            lowerBound: true,
            bytes: this.receivedBytes,
            durationMs,
        };
    }
}
