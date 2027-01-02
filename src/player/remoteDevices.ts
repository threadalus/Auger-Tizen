import { type Clock, sleep, systemClock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { operations } from "../api/operations.ts";
import { remotePlaybackOperations } from "../api/remotePlaybackOperations.ts";
import { type NativeSession, SessionError } from "../session/session.ts";
import {
    REMOTE_PLATFORM,
    type RemoteCommand,
    type RemoteDevice,
    type RemoteResponseRequest,
    type RemoteSnapshot,
    type RemoteSyncRequest,
} from "../contracts/v2/remotePlayback.ts";
import type { PlaybackCapabilities } from "../contracts/v2/playback.ts";
import type { PublicStorage } from "../session/deviceIdentity.ts";
import type { RemoteControlName, RemotePlaybackPort, RemotePlaybackState } from "./controller.ts";
import { GroupTransport } from "./groupTransport.ts";
import { GROUP_MARGIN, RemoteClock, RemoteFollowing, RemoteLine, type RemoteStep } from "./remoteTiming.ts";

export interface RemoteDevicesSession extends Pick<NativeSession, "call" | "activeProfile" | "authoritySignal" | "onAuthorityChange"> {}

export interface RemoteDevicesOptions {
    readonly session: RemoteDevicesSession;
    readonly name: string;
    readonly clock?: Clock;
    readonly isBusy?: () => boolean;
    readonly storage?: PublicStorage;
    /** The signal aborts once the server or this TV no longer wants the start. `aim`: it joins others that play. */
    readonly open: (command: RemoteCommand, signal: AbortSignal, aim?: RemoteStartAim) => void | Promise<void>;
}

export interface RemoteStartAim {
    /** The others' position minus this TV's clock. */
    readonly line: number;
    readonly setup: number;
}

/** A start that holds its first frame until the others get there. */
interface Cue {
    readonly command: RemoteCommand;
    /** The others' position minus the server's clock. */
    readonly line: number;
    readonly screens: Set<string>;
    readyAt?: number;
    waitsSince?: number;
    /** Set while its first frame shows. */
    finish?: () => void;
}

type CommandPhase = "seen" | "starting" | "acting" | "settled";
interface CommandState {
    readonly command: RemoteCommand;
    phase: CommandPhase;
    running: boolean;
    /** The title was handed to the player. */
    opened?: true;
    response?: RemoteResponseRequest;
    responseSent: boolean;
    responseInFlight: boolean;
    retryAt: number;
    retryMs: number;
    readonly withdrawn: AbortController;
}

const WAIT_MS = 15_000;
const START_WAIT_MS = 90_000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_RETRY_AFTER_MS = 300_000;
/** The server answers at once while a command waits, so an unchanged answer is not asked for again right away. */
const REPOLL_MS = 250;
/** Leaves the server time to restore the other screen before it gives up on a start. */
const START_MARGIN_MS = 5_000;
/** The server moves a playing screen on by itself, so only a jump away from that is news. */
const POSITION_JUMP_SECONDS = 2;
/** A phone matches its sound to this one's reports. An S95C stalled for 0.4 seconds just after it started. */
const GROUP_JUMP_SECONDS = 0.15;
const REQUIRED_FEATURE: Partial<Record<RemoteCommand["operationAction"], string>> = {
    launch: "playback_launch_v1", move: "playback_move_v1", add: "playback_group_v1", next: "playback_group_v1",
};
// How this TV keeps step with a leader: SiloRemoteDevices.swift:636-700,1366-1540,1831-1895 (silo-apple b4e4855e).
/** A poll of a group is held no longer than this. */
const GROUP_WAIT_MS = 5_000;
/** How often it asks while the leader's line moves or this screen gets in step. */
const BRISK_MS = 200;
const SOON_MS = 60;
const SETTLED_MS = 250;
const REST_MS = 500;
/** Without news of the leader for this long there is nothing to go by. */
const SILENT_MS = 15_000;
/** A joining screen waits this long for the others to show up, and this long for them to get here. */
const LONGEST_ALONE_SECONDS = 1.5;
const LONGEST_CUE_SECONDS = 10;
/** A timed start is handed to the player this long beforehand, or sooner if Play takes longer here. */
const PLAY_EARLY_MS = 350;
const SETUP_KEY = "auger.remote.setupTime";
/** The server expects a leader that loads to report this often. A stalled player redraws nothing by itself. */
const LEADER_BEAT_MS = 500;
const REFUSED_STATUSES = new Set([401, 403]);

function statusOf(error: unknown): number {
    return error instanceof ApiError ? error.status ?? 0 : 0;
}

/** This account cannot take part. A 404 or 409 only means that a device, command or player changed. */
function isRefused(error: unknown): boolean {
    return REFUSED_STATUSES.has(statusOf(error)) || (error instanceof ApiError && error.problemId === "capability_disabled") || (error instanceof SessionError && error.reason !== "unavailable");
}

function retryAfterMs(error: unknown): number {
    const seconds = error instanceof ApiError || error instanceof SessionError ? error.retryAfterSeconds : undefined;
    return seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000)) : 0;
}

function commandDeadline(command: RemoteCommand, serverMs: number): number {
    return Math.max(0, command.expiresAtMs - serverMs);
}

/** "Samsung S95C" from a model code such as QA77S95CAWXXY: a region, the size, then the series. */
export function remoteDeviceName(deviceName: string): string {
    const name = deviceName.trim();
    const series = /^[A-Z]{2}\d{2,3}((?:S|QN?|LS)\d{2,3}[A-Z]|[A-Z]{2}\d{4})/.exec(name)?.[1];
    if (series !== undefined) return `Samsung ${series}`;
    return /samsung/i.test(name) ? name : `${name} Samsung TV`.trim();
}

export class RemoteDevices {
    private readonly session: RemoteDevicesSession;
    private readonly name: string;
    private readonly clock: Clock;
    private readonly isBusy: () => boolean;
    private readonly open: RemoteDevicesOptions["open"];
    private readonly lifetime = new AbortController();
    private commandAbort = new AbortController();
    private readonly stopAuthority: () => void;
    private readonly commands = new Map<string, CommandState>();
    private readonly playerListeners = new Set<() => void>();
    private player: RemotePlaybackPort | undefined;
    private stopPlayerSubscription: (() => void) | undefined;
    private visible = false;
    private destroyed = false;
    private capability: PlaybackCapabilities | undefined;
    private capabilityGeneration = -1;
    private disabledGeneration = -1;
    private snapshot: RemoteSnapshot | undefined;
    private group: GroupTransport | undefined;
    private serverOffsetMs = 0;
    private serverClock = new RemoteClock();
    private receivedAt = 0;
    private measures = false;
    private briskUntil = 0;
    private pollAbort: AbortController | undefined;
    private pollWaits = false;
    private pollTask: Promise<void> | undefined;
    private wakeQueued = false;
    private cancelPause: (() => void) | undefined;
    private reported: { readonly state: RemotePlaybackState; readonly at: number } | undefined;
    /** A player the server does not accept in the directory, such as a title in several parts. */
    private refusedSession: string | undefined;
    /** The release of the last remote start that did not play. */
    private closing: { readonly start: RemoteCommand; readonly released: Promise<boolean> } | undefined;
    private launching: Promise<void> | undefined;
    private readonly line = new RemoteLine();
    private readonly following = new RemoteFollowing();
    /** Whom the line and the last corrections belong to. */
    private leading: Pick<RemoteDevice, "id" | "sessionId" | "fileId"> | undefined;
    private cue: Cue | undefined;
    /** It joined a leader that stands still, and goes on with it. */
    private joinedPaused = false;
    private cancelPace: (() => void) | undefined;
    private cancelBeat: (() => void) | undefined;
    private readonly storage: PublicStorage | undefined;
    private backoffMs = INITIAL_BACKOFF_MS;
    private backingOff = false;
    private authorityGeneration: number;

    constructor(options: RemoteDevicesOptions) {
        this.session = options.session;
        // The server refuses control characters and more than 120 characters.
        this.name = Array.from(options.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim()).slice(0, 120).join("").trim() || "Samsung TV";
        this.clock = options.clock ?? systemClock;
        this.isBusy = options.isBusy ?? (() => false);
        this.open = options.open;
        this.storage = options.storage;
        this.authorityGeneration = this.session.authoritySignal.aborted ? -1 : 0;
        this.stopAuthority = this.session.onAuthorityChange(() => this.resetForAuthority());
    }

    attachPlayer(player: RemotePlaybackPort | undefined): void {
        if (this.player === player) return;
        this.stopPlayerSubscription?.();
        this.stopPlayerSubscription = undefined;
        this.clearGroup();
        this.player = player;
        if (player !== undefined) this.stopPlayerSubscription = player.subscribeRemote(() => this.playerChanged());
        this.playerChanged();
    }

    setVisible(visible: boolean): void {
        if (this.destroyed || this.visible === visible) return;
        this.visible = visible;
        if (!visible) {
            this.clearGroup();
            this.abortCommands();
            // Only what has not begun runs again when the TV returns.
            for (const [id, state] of this.commands) if (state.phase === "seen" && state.response === undefined) this.commands.delete(id);
            this.reported = undefined;
            this.stopFollowing();
            this.abortPoll();
            this.cancelPause?.();
            return;
        }
        this.ensurePoll();
    }

    start(): void {
        if (!this.destroyed) this.ensurePoll();
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.visible = false;
        this.clearGroup();
        this.lifetime.abort();
        this.commandAbort.abort();
        this.stopFollowing();
        this.abortPoll();
        this.cancelPause?.();
        this.stopPlayerSubscription?.();
        this.stopPlayerSubscription = undefined;
        this.stopAuthority();
        this.playerListeners.clear();
    }

    private resetForAuthority(): void {
        this.abortCommands();
        this.authorityGeneration++;
        this.capability = undefined;
        this.capabilityGeneration = -1;
        this.disabledGeneration = -1;
        this.snapshot = undefined;
        this.clearGroup();
        this.serverOffsetMs = 0;
        this.serverClock = new RemoteClock();
        this.commands.clear();
        this.reported = undefined;
        this.refusedSession = undefined;
        this.closing = undefined;
        this.stopFollowing();
        this.backoffMs = INITIAL_BACKOFF_MS;
        this.abortPoll();
        this.cancelPause?.();
        this.pollTask = undefined;
        if (this.visible) this.ensurePoll();
    }

    private abortCommands(): void {
        this.commandAbort.abort();
        this.commandAbort = new AbortController();
    }

    private playerChanged(): void {
        for (const listener of [...this.playerListeners]) listener();
        const state = this.reportableState();
        if (this.group && this.group.source.sessionId !== state?.sessionId) this.clearGroup();
        // The player redraws several times a second. Interrupt the wait only for what the server cannot work out itself.
        if (this.isNews(state)) this.wakePoll();
    }

    private isNews(state: RemotePlaybackState | undefined): boolean {
        const last = this.reported?.state;
        if (state === undefined || last === undefined) return state !== last;
        if (state.sessionId !== last.sessionId || state.contentId !== last.contentId || state.paused !== last.paused
            || state.audioTrackId !== last.audioTrackId || state.subtitleTrackId !== last.subtitleTrackId || state.subtitlesOff !== last.subtitlesOff) return true;
        const elapsed = last.paused ? 0 : (this.clock.now() - this.reported!.at) / 1000;
        // The other screens of a group go by what this one reports.
        const jump = this.snapshot?.devices.some(device => device.id === this.snapshot?.selfId && device.groupId !== undefined) === true ? GROUP_JUMP_SECONDS : POSITION_JUMP_SECONDS;
        return Math.abs(state.positionSeconds - last.positionSeconds - elapsed) >= jump;
    }

    private ensurePoll(): void {
        if (this.destroyed || !this.visible || this.session.activeProfile === undefined || this.pollTask !== undefined || this.disabledGeneration === this.authorityGeneration) return;
        const generation = this.authorityGeneration;
        this.pollTask = this.poll(generation).finally(() => {
            if (this.pollTask !== undefined && generation === this.authorityGeneration) this.pollTask = undefined;
            if (!this.destroyed && this.visible && generation === this.authorityGeneration) this.ensurePoll();
        });
    }

    private abortPoll(): void {
        this.pollAbort?.abort();
        this.pollAbort = undefined;
    }

    private wakePoll(): void {
        if (this.destroyed || !this.visible) return;
        this.wakeQueued = true;
        // News interrupts a wait. A request that does not wait is left to finish, or a slow server would never be heard.
        if (this.pollWaits) this.abortPoll();
        // News does not cut a backoff short.
        if (!this.backingOff) this.cancelPause?.();
        this.ensurePoll();
    }

    private async poll(generation: number): Promise<void> {
        const signal = this.lifetime.signal;
        while (!this.destroyed && this.visible && generation === this.authorityGeneration && generation !== this.disabledGeneration && !signal.aborted) {
            const profile = this.session.activeProfile;
            if (profile === undefined) return;
            let sessionId: string | undefined;
            let unchanged = false;
            let requestAbort: AbortController | undefined;
            try {
                const capabilities = await this.readCapabilities(generation);
                if (capabilities === undefined || !this.visible) return;
                this.capability = capabilities;
                const request = this.syncRequest(capabilities);
                sessionId = request.session_id;
                const sentAt = this.clock.now();
                const abort = requestAbort = new AbortController();
                this.pollAbort = abort;
                this.pollWaits = (request.wait_ms ?? 0) > 0;
                const linkedAbort = (): void => abort.abort();
                signal.addEventListener("abort", linkedAbort, { once: true });
                this.session.authoritySignal.addEventListener("abort", linkedAbort, { once: true });
                try {
                    const result = await this.session.call({ ...remotePlaybackOperations.sync(request), profileScoped: true, signal: abort.signal });
                    if (generation !== this.authorityGeneration || this.destroyed || !this.visible) return;
                    this.accept(result, request.revision, request.wait_ms === 0 ? sentAt : undefined);
                    this.backoffMs = INITIAL_BACKOFF_MS;
                    unchanged = result.revision <= (request.revision ?? 0) && this.clock.now() - sentAt < REPOLL_MS;
                } finally {
                    signal.removeEventListener("abort", linkedAbort);
                    this.session.authoritySignal.removeEventListener("abort", linkedAbort);
                    if (this.pollAbort === requestAbort) this.pollAbort = undefined;
                }
                if (this.wakeQueued) this.wakeQueued = false;
                else if (this.isBrisk) await this.pause(BRISK_MS);
                else if (unchanged) await this.pause(REPOLL_MS);
            } catch (error) {
                if (this.destroyed || generation !== this.authorityGeneration || !this.visible || signal.aborted) return;
                // The wait was interrupted to send news.
                if (requestAbort?.signal.aborted === true) continue;
                if (this.disableIfRefused(error)) return;
                if (statusOf(error) === 409 && sessionId !== undefined && sessionId !== this.refusedSession) {
                    this.refusedSession = sessionId;
                    this.clearGroup();
                    continue;
                }
                const delay = retryAfterMs(error) || this.backoffMs;
                this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
                this.backingOff = true;
                await this.pause(delay);
                this.backingOff = false;
            }
        }
    }

    private pause(ms: number): Promise<void> {
        return new Promise(resolve => {
            const finish = (): void => {
                cancel();
                this.cancelPause = undefined;
                resolve();
            };
            const cancel = this.clock.schedule(finish, ms);
            this.cancelPause = finish;
        });
    }

    private async readCapabilities(generation: number): Promise<PlaybackCapabilities | undefined> {
        if (this.capability !== undefined && this.capabilityGeneration === generation) return this.capability;
        const capabilities = await this.session.call({ ...operations.playbackCapabilities(), profileScoped: true, signal: this.session.authoritySignal });
        if (generation !== this.authorityGeneration || this.destroyed) return undefined;
        this.capabilityGeneration = generation;
        if (!capabilities.allowed || !capabilities.features.includes("remote_devices_v1")) {
            this.disabledGeneration = generation;
            return undefined;
        }
        return capabilities;
    }

    private syncRequest(capabilities: PlaybackCapabilities): RemoteSyncRequest {
        const state = this.reportableState();
        this.reported = state === undefined ? undefined : { state, at: this.clock.now() };
        const request: RemoteSyncRequest = {
            name: this.name,
            platform: REMOTE_PLATFORM,
            revision: this.snapshot?.revision ?? 0,
            wait_ms: this.snapshot === undefined || this.wakeQueued || this.measures || this.isBrisk ? 0 : this.isTogether ? GROUP_WAIT_MS : WAIT_MS,
            features: [],
        };
        if (state !== undefined) {
            const sampled = this.snapshot !== undefined && capabilities.features.includes("remote_sample_time_v1") ? Math.round(this.clock.now() + this.serverOffsetMs) : undefined;
            return {
                ...request,
                session_id: state.sessionId!,
                content_id: state.contentId,
                position: state.positionSeconds,
                paused: state.paused,
                ...(sampled === undefined ? {} : { sampled_at_ms: sampled }),
                ...(state.audioTrackId === undefined ? {} : { audio_track_id: state.audioTrackId }),
                ...(state.subtitleTrackId === undefined ? (state.subtitlesOff ? { subtitles_off: true } : {}) : { subtitle_track_id: state.subtitleTrackId }),
            };
        }
        return request;
    }

    /** This screen plays with others, or is about to. */
    private get isTogether(): boolean {
        return this.cue !== undefined || this.snapshot?.devices.some(device => device.id === this.snapshot?.selfId && device.groupId !== undefined) === true;
    }

    private get isBrisk(): boolean {
        return this.isTogether && (this.clock.now() < this.briskUntil || this.serverClock.isStale(this.clock.now() / 1000));
    }

    private stayBrisk(ms: number): void { this.briskUntil = Math.max(this.briskUntil, this.clock.now() + ms); }

    /** Tells and asks the server right away. */
    private hurry(ms = 1_500): void {
        this.stayBrisk(ms);
        this.wakePoll();
    }

    private get serverNow(): number { return (this.clock.now() + this.serverOffsetMs) / 1000; }

    private reportableState(): RemotePlaybackState | undefined {
        // It holds its first frame. Its start is not answered yet.
        if (this.cue !== undefined) return undefined;
        const state = this.player?.remoteState();
        if (state === undefined || state.sessionId === undefined || state.sessionId === this.refusedSession || !state.presented || state.hidden || state.watchParty || state.live || state.extra) return undefined;
        return state;
    }

    private disableIfRefused(error: unknown): boolean {
        if (!isRefused(error)) return false;
        this.disabledGeneration = this.authorityGeneration;
        this.clearGroup(this.group?.pending);
        this.stopFollowing();
        this.abortPoll();
        this.cancelPause?.();
        return true;
    }

    private clearGroup(failed = false): void {
        if (!this.group) return;
        this.group.destroy();
        this.group = undefined;
        this.player?.setGroupTransport(undefined, failed);
    }

    private syncGroup(snapshot: RemoteSnapshot): void {
        const self = snapshot.devices.find(device => device.id === snapshot.selfId);
        const { id, groupId, sessionId } = self ?? {};
        if (!id || !groupId || !sessionId || sessionId !== this.reportableState()?.sessionId || !this.capability?.features.includes("playback_group_v1")) {
            return this.clearGroup();
        }
        const source = this.group?.source;
        if (source?.id !== id || source.groupId !== groupId || source.sessionId !== sessionId) {
            this.group?.destroy();
            this.group = new GroupTransport({ id, groupId, sessionId }, {
                session: this.session,
                clock: this.clock,
                accept: result => this.accept(result),
                refresh: () => this.wakePoll(),
                changed: failed => this.player?.setGroupTransport(this.group, failed),
                disableIfRefused: error => this.disableIfRefused(error),
            });
            this.player?.setGroupTransport(this.group);
        }
        this.group?.accept(snapshot, self?.leader === true);
    }

    /** `sentAt`: when it was asked for, if the server answered at once. */
    private accept(snapshot: RemoteSnapshot, pollRevision?: number, sentAt?: number): void {
        const current = this.snapshot;
        const now = this.clock.now();
        if (sentAt !== undefined) this.serverClock.record(sentAt / 1000, snapshot.serverMs / 1000, now / 1000);
        // Only a poll of the latest revision can detect a server restore. Older replies can race an operation.
        if (current && snapshot.revision < current.revision && pollRevision !== current.revision) return;
        if (current !== undefined && snapshot.revision === current.revision && snapshot.serverMs < current.serverMs) return;
        this.snapshot = snapshot;
        this.receivedAt = now;
        const offset = snapshot.serverMs - now, known = this.serverClock.offset * 1000;
        this.serverOffsetMs = this.serverClock.isKnown ? known : offset;
        // This answer was late, or the server's clock was set since. Only a request that is answered at once can tell.
        this.measures = sentAt === undefined && this.serverClock.isKnown && Math.abs(offset - known) > 1_000;
        this.syncGroup(snapshot);
        this.trackLeader(snapshot);
        for (const [id, state] of this.commands) {
            if (snapshot.commands.some(command => command.id === id)) continue;
            // The server took it back. A start that has not played yet must not.
            state.withdrawn.abort();
            if (!state.running && state.phase === "starting" && state.opened === true) {
                // Taken back while this TV was hidden. The player it opened still has to close.
                state.running = true;
                this.launching = this.startCommand(state, snapshot.serverMs).finally(() => { state.running = false; });
                continue;
            }
            if (!state.running && (state.response === undefined || state.responseSent)) this.commands.delete(id);
        }
        for (const command of snapshot.commands) this.receive(command, snapshot.serverMs);
        for (const state of this.commands.values()) void this.sendResponse(state);
        if (this.cancelPace === undefined) this.pace();
        if (this.cancelBeat === undefined) this.beat();
    }

    /** Looks for news on a timer while other screens go by this one. */
    private beat(): void {
        this.cancelBeat = undefined;
        const state = this.reportableState();
        const leads = this.snapshot?.devices.some(device => device.id === this.snapshot?.selfId && device.groupId !== undefined && device.leader) === true;
        if (!leads || state === undefined || state.paused || !this.visible || this.disabledGeneration === this.authorityGeneration) return;
        if (this.isNews(state)) this.wakePoll();
        this.cancelBeat = this.clock.schedule(() => this.beat(), LEADER_BEAT_MS);
    }

    /** The screen this one plays along with. */
    private leader(): RemoteDevice | undefined {
        const devices = this.snapshot?.devices ?? [], cue = this.cue;
        if (cue !== undefined) return this.cuedLeader(cue, devices);
        const self = devices.find(device => device.id === this.snapshot?.selfId);
        if (self?.groupId === undefined) return undefined;
        // The lead can pass to this screen while it still waits on a frame. It starts as the one that it waits for gets there.
        const awaited = self.leader && this.player?.remoteState()?.held ? this.leading?.id : undefined;
        return devices.find(device => (self.leader ? device.id === awaited : device.leader)
            && device.groupId === self.groupId && device.contentId === self.contentId && device.fileId === self.fileId);
    }

    /** Whom a joining screen goes by. It is in no group yet, and several rooms may play this title. */
    private cuedLeader(cue: Cue, devices: readonly RemoteDevice[]): RemoteDevice | undefined {
        const { command, screens } = cue;
        const members = (source: RemoteDevice): readonly RemoteDevice[] => devices.filter(device => device.id === source.id || (source.groupId !== undefined && device.groupId === source.groupId));
        const sources = devices.filter(device => device.id !== this.snapshot?.selfId && device.sessionId !== undefined && (device.groupId === undefined || device.leader)
            && device.contentId === command.contentId && device.fileId === command.fileId);
        const known = (source: RemoteDevice): number => members(source).filter(device => screens.has(device.id)).length;
        let found = sources.filter(source => known(source) > 0).sort((a, b) => known(b) - known(a))[0];
        if (found === undefined) {
            const expected = cue.line + this.serverNow, away = (device: RemoteDevice): number => Math.abs(device.position - expected);
            const playing = sources.filter(source => !source.paused);
            // A start that took long to get here is no longer where they are, but never by more than it lasts.
            const near = playing.filter(source => away(source) < (playing.length > 1 ? 5 : 90));
            const named = near.filter(source => command.sourceName !== undefined && members(source).some(device => device.name === command.sourceName));
            found = (named.length > 0 ? named : near).sort((a, b) => away(a) - away(b))[0];
        }
        if (found !== undefined) for (const device of members(found)) screens.add(device.id);
        return found;
    }

    private trackLeader(snapshot: RemoteSnapshot): void {
        const found = this.leader(), last = this.leading;
        if (found === undefined) {
            if (last !== undefined || this.cue === undefined) this.line.reset();
            this.leading = undefined;
            // Nobody to go by. The command still says where playback was.
            if (this.cue !== undefined) this.line.add(this.cue.line, this.serverNow);
            return;
        }
        if (last?.id !== found.id || last.sessionId !== found.sessionId || last.fileId !== found.fileId) {
            this.leading = found;
            this.line.reset();
            this.hurry();
        }
        if (found.paused) this.line.reset();
        // A leader that is loading ends that at any moment.
        else if (this.line.add(found.position - snapshot.serverMs / 1000, this.serverNow)) this.stayBrisk(1_500);
    }

    private pace(): void {
        this.cancelPace?.();
        this.cancelPace = undefined;
        const next = this.keepUp();
        if (next !== undefined) this.cancelPace = this.clock.schedule(() => this.pace(), next);
    }

    /** One look at how this screen keeps up. Returns when to look again, or undefined while only the server can change anything. */
    private keepUp(): number | undefined {
        const player = this.player, snapshot = this.snapshot;
        if (!this.visible || this.destroyed || player === undefined || snapshot === undefined || this.disabledGeneration === this.authorityGeneration) return undefined;
        if (this.cue !== undefined) return this.keepCue(this.cue, player);
        const leader = this.leader(), state = this.reportableState();
        if (leader === undefined || state === undefined) return undefined;
        if (!this.serverClock.isKnown || this.clock.now() - this.receivedAt > SILENT_MS) return REST_MS;
        // A Pause for the group comes as a command. A leader that stands still without one leaves this screen to play on.
        const leads = snapshot.devices.some(device => device.id === snapshot.selfId && device.leader);
        if (!leader.paused && (!leads || this.line.isSteady)) player.keepHold();
        if (snapshot.commands.length > 0 || this.group?.pending) return SOON_MS;
        if (!state.paused) this.joinedPaused = false;
        else if (this.joinedPaused && !leader.paused) player.holdRemote();
        else return undefined;
        const screen = player.remoteScreen();
        if (screen === undefined) return SOON_MS;
        this.perform(this.following.step(this.line, screen, state.durationSeconds, this.serverNow), player);
        // Others only show it. The leader's line is the one that counts.
        if (this.reported !== undefined && this.clock.now() - this.reported.at > 300 && this.isNews(player.remoteState())) this.wakePoll();
        return this.following.isSettled ? SETTLED_MS : SOON_MS;
    }

    private perform(step: RemoteStep, player: RemotePlaybackPort): void {
        if (step.kind === "wait") return;
        if (step.kind === "start") player.startRemote(step.when - this.serverNow);
        else player.parkRemote(step.position);
        this.hurry();
    }

    /** Holds a joining screen's first frame until the leader gets there. */
    private keepCue(cue: Cue, player: RemotePlaybackPort): number | undefined {
        const state = player.remoteState();
        if (cue.finish === undefined || state === undefined) return undefined;
        const now = this.clock.now() / 1000;
        if (cue.readyAt === undefined) {
            const aimed = player.remoteAimed();
            if (aimed?.setup !== undefined) this.learnSetup(aimed.setup);
            cue.readyAt = now;
            this.following.cued(aimed?.loadTime);
            player.holdRemote();
        }
        player.keepHold();
        const screen = player.remoteScreen(), source = this.leader();
        // Something paused it here, or it plays.
        if (state.paused || (this.following.hasStarted(this.serverNow) && screen?.isRolling)) return cue.finish(), undefined;
        if (source?.paused && now - cue.readyAt > 0.4) {
            // Nothing moves. Its frame is where they stopped.
            void player.remoteControl("pause");
            if (screen !== undefined && Math.abs(source.position - screen.position) > 0.1) void player.remoteControl("seek", source.position);
            this.joinedPaused = true;
            return cue.finish(), undefined;
        }
        // A seek under way takes its time.
        if (cue.waitsSince === undefined || (source !== undefined && screen?.isReady === false)) cue.waitsSince = now;
        if (screen !== undefined) this.perform(this.following.step(this.line, screen, state.durationSeconds, this.serverNow), player);
        // Better roughly in step than stuck on a frame.
        if (now - cue.waitsSince > (source === undefined ? LONGEST_ALONE_SECONDS : LONGEST_CUE_SECONDS)) {
            player.startRemote(0.2);
            return cue.finish(), undefined;
        }
        return SOON_MS;
    }

    /** How long this TV takes from a start to its first frame, apart from loading the film. */
    private get setupSeconds(): number {
        const known = Number(this.storage?.getItem(SETUP_KEY));
        return known > 0 && known <= 5 ? known : 2;
    }

    private learnSetup(took: number): void {
        this.storage?.setItem(SETUP_KEY, String(this.setupSeconds * 0.5 + Math.min(5, Math.max(0.5, took)) * 0.5));
    }

    private stopFollowing(): void {
        this.cancelBeat?.();
        this.cancelBeat = undefined;
        this.cancelPace?.();
        this.cancelPace = undefined;
        this.cue = undefined;
        this.leading = undefined;
        this.joinedPaused = false;
        this.line.reset();
    }

    private receive(command: RemoteCommand, serverMs: number): void {
        let state = this.commands.get(command.id);
        if (state === undefined) {
            state = { command, phase: "seen", running: true, responseSent: false, responseInFlight: false, retryAt: 0, retryMs: INITIAL_BACKOFF_MS, withdrawn: new AbortController() };
            this.commands.set(command.id, state);
            void this.runCommand(state, serverMs).finally(() => { state!.running = false; });
        } else if (state.response !== undefined && !state.responseSent) {
            // accept() sends it again.
        } else if (!state.running && state.phase === "starting") {
            // This TV was hidden while the title opened.
            state.running = true;
            void this.runCommand(state, serverMs).finally(() => { state!.running = false; });
        }
    }

    private async runCommand(state: CommandState, serverMs: number): Promise<void> {
        const command = state.command;
        const signal = this.commandAbort.signal;
        if (signal.aborted || this.destroyed || !this.visible) return;
        if (commandDeadline(command, serverMs) <= 0) { state.phase = "settled"; return; }
        if (command.action === "offer" || command.action === "start" || command.action === "restore") {
            const opening = [...this.commands.values()].find(other => other !== state && other.phase === "starting");
            if (opening !== undefined) {
                if (!opening.withdrawn.signal.aborted) return this.respond(state, "failed");
                // The server took that start back. Its player closes first.
                await this.launching;
                if (signal.aborted || state.withdrawn.signal.aborted || this.destroyed || !this.visible) return;
                serverMs = this.clock.now() + this.serverOffsetMs;
                if (commandDeadline(command, serverMs) <= 0) { state.phase = "settled"; return; }
            }
        }
        if (command.action === "offer") {
            if (command.operationAction === "unknown") { state.phase = "settled"; return; }
            const requiredFeature = REQUIRED_FEATURE[command.operationAction];
            if (requiredFeature !== undefined && !this.capability?.features.includes(requiredFeature)) return this.respond(state, "failed");
            if (!this.canAcceptPlayback()) return this.respond(state, "failed");
            return this.respond(state, "ready");
        }
        if (command.action === "start" || command.action === "restore") return this.launching = this.startCommand(state, serverMs);
        if (command.action === "yield" || command.action === "stop") return this.stopCommand(state, serverMs);
        if (command.action === "play" || command.action === "pause" || command.action === "seek") return this.transportCommand(state, serverMs);
        state.phase = "settled";
    }

    private canAcceptPlayback(): boolean {
        if (!this.visible || this.isBusy()) return false;
        const state = this.player?.remoteState();
        return state === undefined || (!state.presented && state.sessionId === undefined && !state.busy);
    }

    private async startCommand(state: CommandState, serverMs: number): Promise<void> {
        const command = state.command;
        const signal = this.commandAbort.signal;
        if (command.operationAction === "unknown" || command.contentId === undefined || command.fileId === undefined || command.playbackAttemptId === undefined || command.position === undefined || command.paused === undefined) {
            if (command.operationAction === "unknown") state.phase = "settled";
            else this.respond(state, "failed");
            return;
        }
        const requiredFeature = REQUIRED_FEATURE[command.operationAction];
        if (requiredFeature !== undefined && !this.capability?.features.includes(requiredFeature)) return this.respond(state, "failed");
        const matches = (current: RemotePlaybackState | undefined): current is RemotePlaybackState => current !== undefined
            && current.playbackAttemptId === command.playbackAttemptId && current.contentId === command.contentId && current.fileId === command.fileId;
        // A second open would reuse the attempt id.
        const opened = state.opened === true || matches(this.player?.remoteState());
        if (!opened && !this.canAcceptPlayback()) return this.respond(state, "failed");
        state.phase = "starting";
        this.closing = undefined;
        const deadline = this.clock.now() + Math.min(START_WAIT_MS, commandDeadline(command, serverMs)) - START_MARGIN_MS;
        const cue = this.cue = opened ? undefined : this.cueFor(command, serverMs);
        const launch = new AbortController();
        const cancel = (): void => launch.abort();
        const cancelDeadline = this.clock.schedule(cancel, Math.max(0, deadline - this.clock.now()));
        state.withdrawn.signal.addEventListener("abort", cancel, { once: true });
        signal.addEventListener("abort", cancel, { once: true });
        if (state.withdrawn.signal.aborted) cancel();
        let ready: RemotePlaybackState | undefined;
        let port: RemotePlaybackPort | undefined;
        try {
            if (!opened) await this.open(command, launch.signal, cue && { line: cue.line + this.serverOffsetMs / 1000, setup: this.setupSeconds });
            state.opened = true;
            port = this.player;
            ready = await this.waitForState(
                current => matches(current) && current.presented && !current.hidden && current.sessionId !== undefined,
                current => !matches(current) || current.hidden,
                launch.signal,
            );
            if (cue !== undefined && ready !== undefined) ready = await this.waitForOthers(cue, matches, launch.signal);
        } catch {
            // It never opened.
        } finally {
            if (this.cue === cue) this.cue = undefined;
            cancelDeadline();
            state.withdrawn.signal.removeEventListener("abort", cancel);
            signal.removeEventListener("abort", cancel);
        }
        if (signal.aborted || this.destroyed || !this.visible) return;
        if (ready !== undefined) {
            state.phase = "settled";
            return this.respond(state, "started", ready.positionSeconds, ready.sessionId);
        }
        // A stop for the session this start created closes the player with its own answer.
        const mountedSession = port?.remoteState()?.sessionId;
        const stopping = mountedSession !== undefined && [...this.commands.values()].some(other => other !== state && other.command.sessionId === mountedSession && (other.command.action === "stop" || other.command.action === "yield"));
        if (state.withdrawn.signal.aborted && stopping) { state.phase = "settled"; return; }
        this.closing = port === undefined ? undefined : { start: command, released: port.remoteAbandon(command.playbackAttemptId) };
        const released = await (this.closing?.released ?? true);
        state.phase = "settled";
        // An uncertain stop goes unanswered, so the server cannot start a second copy.
        if (released && !state.withdrawn.signal.aborted) this.respond(state, "failed");
    }

    /** A screen that joins others while they play loads ahead of them. */
    private cueFor(command: RemoteCommand, serverMs: number): Cue | undefined {
        const joins = (command.action === "start" && command.operationAction === "add") || (command.action === "restore" && command.operationAction === "next");
        if (!joins || command.paused !== false || command.position === undefined || !this.serverClock.isKnown) return undefined;
        const cue: Cue = { command, line: command.position - serverMs / 1000, screens: new Set() };
        // Whom it joins shows best now. They may pause or seek before it starts.
        this.cuedLeader(cue, this.snapshot?.devices ?? []);
        return cue;
    }

    private async waitForOthers(cue: Cue, matches: (state: RemotePlaybackState | undefined) => boolean, signal: AbortSignal): Promise<RemotePlaybackState | undefined> {
        await new Promise<void>(resolve => {
            const over = (): void => { if (!matches(this.player?.remoteState())) cue.finish?.(); };
            cue.finish = () => {
                this.playerListeners.delete(over);
                signal.removeEventListener("abort", cue.finish!);
                resolve();
            };
            this.playerListeners.add(over);
            signal.addEventListener("abort", cue.finish, { once: true });
            this.hurry();
            this.pace();
        });
        const state = this.player?.remoteState();
        return !signal.aborted && matches(state) ? state : undefined;
    }

    /** Waits until `earlyMs` before the command's moment. False once the server took it back or this TV stopped listening. */
    private async isDue(state: CommandState, signal: AbortSignal, earlyMs = 0): Promise<boolean> {
        const wait = (state.command.executeAtMs ?? 0) - earlyMs - (this.clock.now() + this.serverOffsetMs);
        if (wait > 0) {
            const over = new AbortController();
            const cancel = (): void => over.abort();
            signal.addEventListener("abort", cancel, { once: true });
            state.withdrawn.signal.addEventListener("abort", cancel, { once: true });
            try { await sleep(this.clock, wait, over.signal, () => new Error("remote command aborted")); }
            catch { return false; }
            finally {
                signal.removeEventListener("abort", cancel);
                state.withdrawn.signal.removeEventListener("abort", cancel);
            }
        }
        return !signal.aborted && !state.withdrawn.signal.aborted && !this.destroyed && this.visible;
    }

    private async stopCommand(state: CommandState, serverMs: number): Promise<void> {
        const command = state.command;
        const signal = this.commandAbort.signal;
        if (signal.aborted || this.destroyed || !this.visible) return;
        if (command.sessionId === undefined || this.player?.remoteState()?.sessionId !== command.sessionId) {
            // The start it stops was taken back before this TV played it.
            if (command.action === "stop") await this.launching;
            // Hidden meanwhile, the TV runs this command again when it returns.
            if (signal.aborted || this.destroyed || !this.visible || this.commands.get(command.id) !== state) return;
            const closing = this.closing;
            // The server names the title, not the attempt, on a stop. It can leave out both.
            if (command.action === "stop" && closing !== undefined
                && (command.contentId ?? closing.start.contentId) === closing.start.contentId && (command.fileId ?? closing.start.fileId) === closing.start.fileId) {
                this.closing = undefined;
                state.phase = "acting";
                // No answer after an uncertain release: the server must not take the stream for closed.
                if (await closing.released) this.respond(state, "ended", command.position, command.sessionId);
                return;
            }
            return this.missed(state);
        }
        if (commandDeadline(command, serverMs) <= 0) { state.phase = "settled"; return; }
        if (!await this.isDue(state, signal)) return;
        if (this.clock.now() + this.serverOffsetMs >= command.expiresAtMs) { state.phase = "settled"; return; }
        const current = this.player?.remoteState();
        if (command.sessionId === undefined || current?.sessionId !== command.sessionId) return this.missed(state);
        state.phase = "acting";
        const result = await this.player?.remoteStop();
        // An uncertain stop goes unanswered: the server must not take the stream for closed.
        if (result?.accepted !== true) return;
        this.respond(state, "ended", result.positionSeconds, result.sessionId);
    }

    /** The session to stop is gone. When the group changes episode, this TV may simply have got there first, and the server takes the command back. */
    private missed(state: CommandState): void {
        if (state.command.operationAction === "next" && this.reportableState() !== undefined) state.phase = "settled";
        else this.respond(state, "failed");
    }

    private async untilFree(state: CommandState, signal: AbortSignal): Promise<void> {
        const over = new AbortController();
        const cancel = (): void => over.abort();
        const cancelExpiry = this.clock.schedule(cancel, Math.max(0, state.command.expiresAtMs - (this.clock.now() + this.serverOffsetMs)));
        signal.addEventListener("abort", cancel, { once: true });
        state.withdrawn.signal.addEventListener("abort", cancel, { once: true });
        await this.waitForState(current => current !== undefined && !current.busy, current => current?.sessionId !== state.command.sessionId, over.signal);
        cancelExpiry();
        signal.removeEventListener("abort", cancel);
        state.withdrawn.signal.removeEventListener("abort", cancel);
    }

    private async transportCommand(state: CommandState, serverMs: number): Promise<void> {
        const command = state.command;
        const signal = this.commandAbort.signal;
        if (signal.aborted || this.destroyed || !this.visible) return;
        const current = this.player?.remoteState();
        if (command.sessionId === undefined || current?.sessionId !== command.sessionId || current.hidden || current.watchParty || current.extra) return this.respond(state, "failed");
        if (command.action === "seek" && command.position === undefined) return this.respond(state, "failed");
        const startsTogether = command.action === "play" && command.position !== undefined && command.executeAtMs !== undefined && this.isTogether && this.serverClock.isKnown;
        if (!await this.isDue(state, signal, startsTogether ? Math.max(PLAY_EARLY_MS, (this.player?.remoteScreen()?.lead ?? 0) * 1000 + SOON_MS) : 0)) return;
        if (this.clock.now() + this.serverOffsetMs >= command.expiresAtMs) { state.phase = "settled"; return; }
        // A seek here, such as the one that catches up with the group, takes longer than the server's half second of notice.
        if (this.player?.remoteState()?.busy === true) await this.untilFree(state, signal);
        if (signal.aborted || state.withdrawn.signal.aborted || this.destroyed || !this.visible) return;
        if (this.clock.now() + this.serverOffsetMs >= command.expiresAtMs) { state.phase = "settled"; return; }
        const name: RemoteControlName = command.action === "play" ? "unpause" : command.action === "pause" ? "pause" : "seek";
        const player = this.player;
        // Another title may play since the wait began.
        if (player?.remoteState()?.sessionId !== command.sessionId) return this.respond(state, "failed");
        state.phase = "acting";
        this.joinedPaused = false;
        this.hurry(3_000);
        if (startsTogether) {
            const reached = await this.startTogether(player, state, signal);
            if (reached !== undefined) {
                state.phase = "settled";
                return this.respond(state, "applied", reached, command.sessionId);
            }
            if (signal.aborted || state.withdrawn.signal.aborted || this.destroyed || !this.visible) return;
        }
        if (command.action === "seek") {
            this.line.reset(command.executeAtMs === undefined ? undefined : command.position! - command.executeAtMs / 1000);
            if (this.leading !== undefined && player.remoteState()?.paused === false && this.serverClock.isKnown) {
                // A little further along, to be waiting for the leader.
                const target = command.position! + GROUP_MARGIN, duration = current.durationSeconds;
                this.following.parked(this.serverNow);
                player.parkRemote(duration === undefined ? target : Math.min(target, Math.max(command.position!, duration - 1)));
                this.group?.seekApplied(command.operationId);
                state.phase = "settled";
                // It is still on its way there.
                return this.respond(state, "applied", duration === undefined ? command.position : Math.min(command.position!, duration), command.sessionId);
            }
        }
        const outcome = await player.remoteControl(name, command.position);
        if (outcome.status !== "completed") return this.respond(state, "failed");
        // Ready for the group's next Play from now on, not when it comes.
        if (command.action === "pause") player.remoteScreen();
        if (command.action === "seek") this.group?.seekApplied(command.operationId);
        const after = this.player?.remoteState();
        state.phase = "settled";
        this.respond(state, "applied", after?.positionSeconds ?? command.position, after?.sessionId ?? command.sessionId);
    }

    /** Starts the same frame as the others at the same instant. Returns where the server should show this screen, or undefined if a plain Play has to do. */
    private async startTogether(player: RemotePlaybackPort, state: CommandState, signal: AbortSignal): Promise<number | undefined> {
        const command = state.command, when = command.executeAtMs! / 1000;
        while (this.serverNow < when - 0.1 && player.remoteScreen()?.isReady !== true) {
            // A viewer presses Pause here before it even starts. The group's own Pause follows.
            if (this.group?.pendingPaused) return player.remoteState()?.positionSeconds;
            await sleep(this.clock, 15, signal, () => new Error("remote command aborted")).catch(() => undefined);
            if (signal.aborted || state.withdrawn.signal.aborted || this.destroyed || !this.visible) return undefined;
        }
        const screen = player.remoteScreen();
        if (screen === undefined || screen.isRolling || player.remoteState()?.sessionId !== command.sessionId) return undefined;
        const offset = command.position! - when, now = this.serverNow;
        // Screens stop a few milliseconds apart. This one can only start the frame it shows, when that is due.
        const start = screen.position - offset;
        if (screen.isReady && start >= now + screen.lead && start < when + 1) {
            player.startRemote(start - now);
            this.following.started(start);
        } else if (this.leading === undefined) {
            return undefined;
        } else {
            // It gets to the line the leader is about to be on.
            this.following.parked(now);
            player.parkRemote(this.following.target(now + offset, screen.lead));
        }
        this.line.reset();
        this.line.add(offset, now);
        return Math.max(0, now + offset);
    }

    private async waitForState(predicate: (state: RemotePlaybackState | undefined) => boolean, isOver: (state: RemotePlaybackState | undefined) => boolean, signal: AbortSignal): Promise<RemotePlaybackState | undefined> {
        if (signal.aborted) return undefined;
        const current = this.player?.remoteState();
        if (predicate(current)) return current;
        return new Promise(resolve => {
            let done = false;
            const finish = (state: RemotePlaybackState | undefined): void => {
                if (done) return;
                done = true;
                this.playerListeners.delete(onChange);
                signal.removeEventListener("abort", abort);
                resolve(state);
            };
            const onChange = (): void => {
                const next = this.player?.remoteState();
                if (predicate(next)) finish(next);
                else if (isOver(next)) finish(undefined);
            };
            const abort = (): void => finish(undefined);
            this.playerListeners.add(onChange);
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) finish(undefined);
            else onChange();
        });
    }

    private respond(state: CommandState, result: RemoteResponseRequest["result"], position?: number, sessionId?: string): void {
        // Another profile, or a newer run of the same command, answers for itself.
        if (this.destroyed || this.commands.get(state.command.id) !== state) return;
        const capabilities = this.capability;
        const sampled = position !== undefined && capabilities?.features.includes("remote_sample_time_v1") === true ? Math.round(this.clock.now() + this.serverOffsetMs) : undefined;
        const body: RemoteResponseRequest = {
            command_id: state.command.id,
            result,
            ...(position === undefined ? {} : { position }),
            ...(sessionId === undefined ? {} : { session_id: sessionId }),
            ...(sampled === undefined ? {} : { sampled_at_ms: sampled }),
        };
        state.response ??= body;
        void this.sendResponse(state);
    }

    private async sendResponse(state: CommandState): Promise<void> {
        if (state.response === undefined || state.responseSent || state.responseInFlight || this.clock.now() < state.retryAt || this.destroyed || !this.visible) return;
        const signal = this.commandAbort.signal;
        if (signal.aborted) return;
        state.responseInFlight = true;
        try {
            await this.session.call({ ...remotePlaybackOperations.response(state.response), profileScoped: true, signal });
            if (signal.aborted || this.destroyed || !this.visible) return;
            state.responseSent = true;
            this.wakePoll();
        } catch (error) {
            if (signal.aborted || this.destroyed) return;
            if (this.disableIfRefused(error)) return;
            // The server no longer waits for this answer, or never will take it. The next snapshot says what to do.
            const status = statusOf(error);
            if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
                state.responseSent = true;
                this.wakePoll();
                return;
            }
            state.retryAt = this.clock.now() + (retryAfterMs(error) || state.retryMs);
            state.retryMs = Math.min(MAX_BACKOFF_MS, state.retryMs * 2);
        } finally {
            state.responseInFlight = false;
        }
    }
}
