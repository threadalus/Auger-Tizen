/**
 * Playing in step with another screen. Ported from silo-apple b4e4855e, SiloRemoteTiming.swift, for a player that can
 * only start the frame it is parked on, which is what AVPlay can do (`Screen.isFixed`). Times are in seconds.
 */

/** The server's clock against this TV's, from requests that are answered right away. */
export class RemoteClock {
    private samples: { readonly offset: number; readonly trip: number; readonly at: number }[] = [];
    private askedAt: number | undefined;
    offset = 0;

    get isKnown(): boolean { return this.samples.length > 0; }
    isStale(now: number): boolean { return this.askedAt === undefined || now - this.askedAt > 120; }

    record(sent: number, server: number, received: number): void {
        this.askedAt = received;
        const trip = Math.max(0, received - sent);
        // A slower answer says too little about when it was given.
        if (trip > 3) return;
        const sample = { offset: server - (sent + received) / 2, trip, at: received };
        // Half the trip, and what two clocks may drift apart since then.
        const doubt = (item: typeof sample): number => item.trip / 2 + Math.abs(received - item.at) * 0.00005;
        const byDoubt = (): typeof this.samples => [...this.samples].sort((a, b) => doubt(a) - doubt(b));
        const best = byDoubt()[0];
        // More than both can be wrong by: the server's clock was set, or another server answers.
        if (best && Math.abs(sample.offset - best.offset) > doubt(sample) + doubt(best) + 0.05) this.samples = [];
        this.samples = this.samples.filter(item => received - item.at <= 600);
        this.samples.push(sample);
        if (this.samples.length > 40) this.samples.splice(this.samples.indexOf(byDoubt().at(-1)!), 1);
        const nearest = byDoubt().slice(0, 3);
        this.offset = nearest.reduce((sum, item) => sum + item.offset, 0) / nearest.length;
    }
}

/** A report further off than this says that playback moved. */
const JUMP = 0.05;
/** Reports that agree have to be this far apart. */
const APART = 0.2;
/** After this long without another report, the server's own count is as good as a second one. */
const SILENCE = 1;
/** This much ahead of where it was, a leader plays, and its clock is unsteady. */
const UNSTEADY = 0.2;

/** Where the leader plays: its position minus the server's clock, which stays the same for as long as it plays on. */
export class RemoteLine {
    offset: number | undefined;
    private reference = 0;
    private since = 0;
    private latest = 0;
    private confirmed = false;
    private planned: number | undefined;

    /** Returns whether playback moved, so that the next report matters. */
    add(offset: number, now: number): boolean {
        const last = this.offset;
        this.latest = now;
        this.offset = offset;
        const ahead = last !== undefined && this.planned === undefined && offset >= this.reference && offset - this.reference <= UNSTEADY && now >= this.since + APART;
        const first = this.planned !== undefined && offset < this.planned - 0.002;
        if (first) this.planned = undefined;
        if (last === undefined || first || Math.abs(offset - this.reference) > JUMP) {
            this.reference = offset;
            this.since = now;
            this.confirmed = ahead;
            return !ahead;
        }
        if (this.planned === undefined && Math.abs(offset - last) > 0.00001 && now >= this.since + APART) this.confirmed = true;
        return false;
    }

    /** The leader plays on, so its line is worth a start. */
    get isSteady(): boolean { return this.offset !== undefined && (this.confirmed || this.latest >= this.since + SILENCE); }

    /** `planned` is where a seek sent the leader. The server shows that like a report until the leader has answered. */
    reset(planned?: number): void {
        this.offset = undefined;
        this.reference = this.since = this.latest = 0;
        this.confirmed = false;
        this.planned = planned;
    }
}

export interface RemoteScreen {
    readonly position: number;
    readonly isRolling: boolean;
    /** Nothing is loading, so a start happens when it is told to. */
    readonly isReady: boolean;
    /** How far ahead of a start Play has to be pressed. */
    readonly lead: number;
}

export type RemoteStep = { readonly kind: "wait" } | { readonly kind: "start"; readonly when: number } | { readonly kind: "park"; readonly position: number };
const WAIT: RemoteStep = { kind: "wait" };

/** How far apart screens may be, wider after every correction that missed. */
const TOLERANCE = [0.05, 0.1, 0.2, 0.4, 0.8] as const;
/** A start is asked for no sooner than this, on the newest reports. */
const NOTICE = 0.35;
/** Waiting longer than this for the leader is a seek in the wrong place. */
const LONGEST_HOLD = 8;
const LONGEST_SEEK = LONGEST_HOLD - 0.5;
/** So many seeks in a row without a start are enough. */
const LONGEST_PARKS = 3;
/** A start this little off the parked frame needs no seek. */
const ON_HAND = 0.002;
/** How far ahead to park when the whole group seeks: the leader takes its time to land as well. */
export const GROUP_MARGIN = 1.5;

/** Parks a frame the leader has yet to reach and starts it as the leader gets there. */
export class RemoteFollowing {
    private loadTime = 0.7;
    private parkedAt: number | undefined;
    private startsAt = -Infinity;
    private nextFix = -Infinity;
    private misses = 0;
    /** A seek of AVPlay can land short of its target. What the last one missed by, and how many in a row led to no start. */
    private asked: number | undefined;
    private short = 0;
    private parks = 0;
    /** The screen is on the line, or getting there on its own. */
    isSettled = false;

    hasStarted(now: number): boolean { return this.startsAt > -Infinity && now >= this.startsAt + 0.05; }

    /** It just loaded, and shows the frame it is to start. */
    cued(loadTime = 0): void {
        this.loadTime = Math.min(LONGEST_SEEK, Math.max(this.loadTime, loadTime));
        this.parked(0);
        // That was no seek to learn from.
        this.parkedAt = undefined;
    }

    /** A seek for the whole group, which this screen parks for. */
    parked(now: number): void {
        this.parkedAt = now;
        this.startsAt = this.nextFix = -Infinity;
        this.misses = this.parks = 0;
        this.asked = undefined;
        this.isSettled = false;
    }

    /** Started together with the others. */
    started(when: number): void {
        this.parks = 0;
        this.asked = undefined;
        this.parkedAt = undefined;
        this.startsAt = when;
        this.nextFix = when + 1;
        this.misses = 0;
        this.isSettled = false;
    }

    /** Where to be waiting for a leader that is at `leader` now. */
    target(leader: number, lead: number): number { return leader + this.loadTime + lead + 0.15 + this.short; }

    step(leaderLine: RemoteLine, screen: RemoteScreen, duration: number | undefined, now: number): RemoteStep {
        const line = leaderLine.offset;
        if (line === undefined || now < this.startsAt + 0.35 || !screen.isReady) return WAIT;
        const leader = now + line;
        // Near the end nothing is left to be in step for.
        if (duration && leader >= duration - 2) return screen.isRolling ? WAIT : this.starts(now + screen.lead);
        if (this.parkedAt !== undefined) {
            const took = now - this.parkedAt;
            this.loadTime = Math.min(LONGEST_SEEK, Math.max(0.1, (this.loadTime + took) / 2, took));
            this.parkedAt = undefined;
            if (this.asked !== undefined) this.short = Math.min(LONGEST_SEEK, Math.max(0, this.short + this.asked - screen.position));
            this.asked = undefined;
        }
        if (!screen.isRolling) return leaderLine.isSteady ? this.start(screen, line, duration, now) : WAIT;
        const drift = Math.abs(leader - screen.position);
        if (drift <= TOLERANCE[Math.min(this.misses, TOLERANCE.length - 1)]!) {
            this.isSettled = now >= this.nextFix || now > this.startsAt + 5;
            // One that always lands late would otherwise stop again and again.
            if (now > this.nextFix && drift <= TOLERANCE[0]) this.misses = 0;
            return WAIT;
        }
        if (now < this.nextFix || !leaderLine.isSteady) return WAIT;
        this.isSettled = false;
        this.misses++;
        return this.park(leader, screen, duration, now);
    }

    private start(screen: RemoteScreen, line: number, duration: number | undefined, now: number): RemoteStep {
        // The leader reaches the parked frame then.
        const meets = screen.position - line;
        if (meets - now > LONGEST_HOLD) return this.park(now + line, screen, duration, now);
        if (meets - now > NOTICE + screen.lead) return WAIT;
        const earliest = now + screen.lead;
        return meets >= earliest - ON_HAND ? this.starts(Math.max(meets, earliest)) : this.park(now + line, screen, duration, now);
    }

    private starts(when: number): RemoteStep {
        this.parks = 0;
        this.startsAt = when;
        // After a correction the waits grow: a screen a little apart beats one that keeps stopping.
        this.nextFix = when + (this.misses > 0 ? Math.min(60, 4 * 2 ** this.misses) : 1);
        return { kind: "start", when };
    }

    private park(leader: number, screen: RemoteScreen, duration: number | undefined, now: number): RemoteStep {
        // Better roughly in step than stuck on a frame. The next correction has to wait its turn.
        if (!screen.isRolling && ++this.parks > LONGEST_PARKS) {
            this.misses++;
            return this.starts(now + screen.lead);
        }
        this.parkedAt = now;
        const target = this.target(leader, screen.lead);
        // Parking past the end would finish the title here first.
        const position = duration ? Math.min(target, Math.max(leader, duration - 1)) : target;
        this.asked = position - this.short;
        return { kind: "park", position };
    }
}

/**
 * A screen that stands on a frame until its leader gets there. Whoever parks it asks for that again and again, so one that
 * lost its leader, its group or the server does not stand there for good.
 */
export class RemoteHold {
    private readonly began: number;
    private since: number;
    private renewed: number;

    constructor(now: number) { this.began = this.since = this.renewed = now; }

    /** `loading`: this screen could not start yet anyway. */
    renew(now: number, loading = false): void {
        this.renewed = now;
        if (loading) this.since = now;
    }

    /** Playback has to go on. */
    isOver(now: number): boolean { return now - this.renewed > 1 || now - this.since > 12 || now - this.began > 25; }
}

/** How much of a film a player loads before its first frame. */
const FIRST_LOAD = 6;

/** Where a screen that joins others starts its film, so that they get there as its first frame shows. */
export class RemoteAim {
    private readonly line: number;
    private readonly setup: number;
    private readonly speed: number | undefined;

    /** `line` is the others' position minus this TV's clock, `setup` what a start takes apart from the film, `speed` in kbit/s. */
    constructor(line: number, setup: number, speed: number | undefined) {
        this.line = line;
        this.setup = setup;
        this.speed = speed;
    }

    position(bitrate: number | undefined, now: number): number { return this.line + now + this.ahead(bitrate); }

    /** What the setup really took, once `frame` shows. Undefined if nobody can tell it from the film's own load. */
    setupUntil(frame: number, bitrate: number | undefined, now: number): number | undefined {
        const load = this.loadTime(bitrate);
        return load > 0 ? this.line + now - frame + this.ahead(bitrate) - load : undefined;
    }

    loadTime(bitrate: number | undefined): number {
        return bitrate && this.speed && bitrate > 0 && this.speed > 0 ? FIRST_LOAD * bitrate / this.speed : 0;
    }

    private ahead(bitrate: number | undefined): number { return Math.min(10, this.setup + this.loadTime(bitrate)) + 0.4; }
}
