// The one automatic speed test: when the server says a learned limit may be retried (`retest_after`), a quick
// test runs once that time has passed and nothing plays. silo-server 2026-10-17-buffering-quality.md
// "When to test" at 878cd81c, silo-apple BandwidthProbeScheduler.swift at 37650bd7. Apple TV's other automatic
// tests are left out, and nothing is read until a server has advertised the feature.

import { retestProbe, runAutomaticSpeedTest, type SpeedTestClient, type SpeedTestNetwork, type SpeedTestResult } from "../api/bandwidthProbe.ts";
import { systemClock, type Clock } from "../api/clock.ts";
import { operations } from "../api/operations.ts";
import type { PlaybackConnection } from "../contracts/v2/connectionSpeed.ts";
import type { PlaybackCapabilities } from "../contracts/v2/playback.ts";
import type { NativeSession } from "../session/session.ts";
import { bandwidthReadings, readingsKey } from "./bandwidthReadings.ts";

/** `startDelay`: the screen settles, and a finished play's last reports arrive, before anything is read or tested. */
const SETTLE_MS = 5_000;
/** `playbackQuietPeriod` after a playback start. */
const QUIET_MS = 60_000;
/** Browsers fire a timer longer than 2^31 ms at once. */
const LONGEST_TIMER_MS = 86_400_000;

interface Owner {
    readonly session: NativeSession;
    readonly network: () => SpeedTestNetwork;
}

export function speedTestClient(session: NativeSession, clock: Clock): SpeedTestClient {
    return {
        base: session.http.base,
        clock,
        capabilities: (signal) => session.call({ ...operations.playbackCapabilities(), profileScoped: true, signal }),
        download: (url, signal) => session.authorizedFetch(url, signal),
        report: (body) => session.call({ ...operations.reportBandwidthProbe(body), profileScoped: true, replayAfterRefresh: false }),
    };
}

/** Does nothing between `end` and the next `begin`, so players and Settings can report to it unconditionally. */
export class SpeedRetest {
    private readonly clock: Clock;
    private owner: Owner | undefined;
    private shown = false;
    /** This session's server offers the retest. */
    private offered = false;
    /** What plays or loads now: "video", "audiobook" or an audio output. */
    private readonly playing = new Set<unknown>();
    private readDue = false;
    private reading: AbortController | undefined;
    private held: PlaybackConnection | undefined;
    private testing: AbortController | undefined;
    private testSpeeds = 0;
    private settledAt = 0;
    private playbackStartedAt = Number.NEGATIVE_INFINITY;
    /** Kept while the app runs, whoever is signed in: the retest times already used, and each server's 429. */
    private readonly attempted = new Set<string>();
    private readonly limitedUntil = new Map<string, number>();
    private cancelTimer: (() => void) | undefined;

    constructor(clock: Clock = systemClock) {
        this.clock = clock;
    }

    /** A Profile opened. */
    begin(session: NativeSession, network: () => SpeedTestNetwork, shown: boolean): void {
        this.end();
        this.owner = { session, network };
        this.shown = shown;
        this.settledAt = this.clock.now();
    }

    /** The Profile, Account or app closed. */
    end(): void {
        this.drop();
        this.owner = undefined;
        this.offered = false;
        this.playing.clear();
    }

    capabilitiesRead(session: NativeSession, capabilities: PlaybackCapabilities): void {
        if (this.owner?.session !== session) return;
        this.offered = retestProbe(capabilities) !== undefined;
        this.wake();
    }

    /** Settings read the connection, so no other read is owed. */
    connectionRead(session: NativeSession, connection: PlaybackConnection): void {
        if (!this.offered || this.owner?.session !== session) return;
        // An earlier read still on its way would bring back what this one replaced.
        this.reading?.abort();
        this.reading = undefined;
        this.readDue = false;
        this.held = connection;
        this.wake();
    }

    /** `source` began or stopped playing or loading. A video that ends may have left a new limit. */
    media(source: unknown, active: boolean): void {
        if (this.owner === undefined || active === this.playing.has(source)) return;
        if (active) {
            this.playing.add(source);
            this.cancelTest();
        } else {
            this.playing.delete(source);
            this.settledAt = this.clock.now();
            if (source === "video") this.readDue = this.offered;
        }
        this.wake();
    }

    /** A title, channel or book starts, also inside a player that is already open. */
    playbackStarting(): void {
        this.playbackStartedAt = this.clock.now();
        this.cancelTest();
        this.wake();
    }

    visible(shown: boolean): void {
        if (shown === this.shown) return;
        this.shown = shown;
        if (shown) this.readAgain();
        else this.drop();
    }

    online(): void {
        this.readAgain();
    }

    /** Test speed replaces a running retest and holds others off until the returned function gets its result. */
    testSpeedStarted(session: NativeSession): (result?: SpeedTestResult) => void {
        this.testSpeeds += 1;
        this.cancelTest();
        this.wake();
        return result => {
            this.testSpeeds -= 1;
            this.settledAt = this.clock.now();
            this.noteLimit(session, result);
            if (result?.kind === "measured" || result?.kind === "notSaved") this.connectionChanged(session);
            // Another Profile may have opened meanwhile, and its retest waited too.
            this.wake();
        };
    }

    /** Test speed or Reset changed what the server keeps, so the held answer is out of date even if Settings never reads the new one. */
    connectionChanged(session: NativeSession): void {
        if (this.owner?.session !== session) return;
        this.cancelTest();
        this.reading?.abort();
        this.reading = undefined;
        this.held = undefined;
        this.readAgain();
    }

    private readAgain(): void {
        this.settledAt = this.clock.now();
        this.readDue = this.offered;
        this.wake();
    }

    private drop(): void {
        this.cancelTest();
        this.reading?.abort();
        this.reading = undefined;
        this.readDue = false;
        this.held = undefined;
        this.wake();
    }

    private cancelTest(): void {
        this.testing?.abort();
        this.testing = undefined;
    }

    private noteLimit(session: NativeSession, result: SpeedTestResult | undefined): void {
        if (result?.kind === "rateLimited") this.limitedUntil.set(session.http.base.baseUrl, this.clock.now() + result.seconds * 1000);
    }

    /** The held retest time, once per server and value, while its limit lasts. */
    private attemptKey(owner: Owner): string | undefined {
        if (this.held?.learnedLimit === undefined || this.held.retestAfter === undefined || this.held.learnedLimit.expiresAt <= this.clock.now()) return undefined;
        const key = `${owner.session.http.base.baseUrl}\n${this.held.retestAfter}`;
        return this.attempted.has(key) ? undefined : key;
    }

    /** Does the next step when it is due, or sets the timer for it. */
    private wake(): void {
        this.cancelTimer?.();
        this.cancelTimer = undefined;
        const owner = this.owner;
        if (owner === undefined || !this.offered || !this.shown || this.playing.size > 0 || this.testSpeeds > 0 || this.reading !== undefined || this.testing !== undefined) return;
        let at = this.settledAt + SETTLE_MS;
        const key = this.attemptKey(owner);
        if (!this.readDue) {
            if (key === undefined) return;
            at = Math.max(at, this.held?.retestAfter ?? 0, this.playbackStartedAt + QUIET_MS, this.limitedUntil.get(owner.session.http.base.baseUrl) ?? 0);
        }
        const wait = at - this.clock.now();
        if (wait > 0) {
            this.cancelTimer = this.clock.schedule(() => { this.wake(); }, Math.min(wait, LONGEST_TIMER_MS));
            return;
        }
        const network = owner.network();
        // Reconnecting, returning to the app or the end of a play tries again.
        if (!network.online || network.metered) return;
        if (this.readDue) void this.read(owner);
        else if (key !== undefined) void this.test(owner, network, key);
    }

    private async read(owner: Owner): Promise<void> {
        const reading = new AbortController();
        this.reading = reading;
        this.readDue = false;
        const connection = await owner.session.call({ ...operations.playbackConnection(), profileScoped: true, signal: reading.signal }).catch(() => undefined);
        if (this.reading !== reading) return;
        this.reading = undefined;
        // A newer read is owed when a video ended meanwhile.
        if (connection !== undefined) this.held = connection;
        // A failed read runs no test: one already due waits for the next check.
        else if ((this.held?.retestAfter ?? 0) <= this.clock.now()) this.held = undefined;
        this.wake();
    }

    private async test(owner: Owner, network: SpeedTestNetwork, key: string): Promise<void> {
        const testing = new AbortController();
        this.testing = testing;
        this.attempted.add(key);
        const client = speedTestClient(owner.session, this.clock);
        const capabilities = async (signal: AbortSignal): Promise<PlaybackCapabilities> => {
            const answer = await client.capabilities(signal);
            this.capabilitiesRead(owner.session, answer);
            return answer;
        };
        const result = await runAutomaticSpeedTest({ ...client, capabilities }, network, testing.signal);
        this.noteLimit(owner.session, result);
        // Test speed, a video or another Profile took over while the report was on its way.
        if (this.testing !== testing) return;
        if (result.kind === "measured") {
            const { base } = owner.session.http;
            const sample = this.held?.playbackSample;
            // The server keeps its playback sample after an automatic test, so the next start still sends the higher of the two.
            bandwidthReadings.adopt(readingsKey(base.baseUrl, owner.session.account?.id, network.transport), { probe: { kbps: result.measurement.kbps, measuredAt: result.measurement.measuredAt }, ...(sample === undefined ? {} : { sample }) });
        }
        this.testing = undefined;
        this.wake();
    }
}

export const speedRetest = new SpeedRetest();
