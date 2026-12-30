// Reads the recaps the viewer opened, asks for the ones the server does not have, and follows them until they are written.
// Ported (AGPL-3.0-or-later) from silo-apple ba1fe4df8c21549875ab6dcdcf5b7c23945ad006 (feat/watch-companion)
// iosApp/iosApp/Screens/Companion/RecapModel.swift, for the player and the title page's Catch Me Up.
//
// Asking spends the server's AI budget, so every request uses up a permission, and only the viewer gives one: by opening a
// recap, or with Try Again. The next read ties it to the point it finds and drops it unless the recap is missing or being
// written then. What a later read finds missing waits for the viewer.
//
// One change does not wait: a recap that turns to another language before it is written, because the server could not read
// the subtitles it meant to use. What the viewer did then covers one request in the new language too, never two in the same one.
import { type Clock, sleep } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { type RecapRequest, watchCompanionOperations as watch } from "../api/watchCompanionOperations.ts";
import type { WatchCompanionRead, WatchCompanionTarget, WatchRecapSection, WatchRecapSentence } from "../contracts/v2/watchCompanion.ts";
import { shownLanguage } from "../i18n/language.ts";
import type { AuthorizedSpec, NativeSession } from "../session/session.ts";

export type RecapKind = "so_far" | "previously" | "last_season";
const KINDS: readonly RecapKind[] = ["so_far", "previously", "last_season"];

/** `failed` waits for the server; `retry` is a failure the viewer may ask about again now. */
export type RecapStatus = "loading" | "writing" | "ready" | "too_early" | "empty" | "no_subtitles" | "off" | "failed" | "retry";
export type TranslationNote = { readonly state: "translating" | "failed" | "original" } | { readonly state: "translated"; readonly from: string };

/** The least a video must have played for So far, and the step the server rounds its points down to. */
export const EARLIEST_POINT = 120;
const POINT_STEP = 30;
/** How far playback may drift from the point a recap was read for and still ask for it. */
const POINT_DRIFT_SECONDS = 25;
const MAX_FAILURES = 4;

/** `off`: the feature or the library's recaps went. `denied`: the viewer may no longer open the title, or Play would start another. */
export type CompanionLoss = "off" | "denied";

/** The library's recaps were turned off since the last read: an answer, not an error. */
class RecapsOff extends Error {}
/** A title page's answer is not about the file it named. */
class OtherTitle extends Error {}

export function lossOf(error: unknown): CompanionLoss | undefined {
    if (error instanceof RecapsOff) return "off";
    if (error instanceof OtherTitle) return "denied";
    if (!(error instanceof ApiError)) return undefined;
    if (error.status === 409) return "off";
    return error.status === 403 || error.status === 404 ? "denied" : undefined;
}

/** How long a busy server asks to be left alone, in seconds. One that names no wait still gets one. */
export function busySeconds(error: unknown): number | undefined {
    if (!(error instanceof ApiError) || (error.status !== 429 && error.status !== 503)) return undefined;
    return Math.min(Math.max(error.retryAfterSeconds ?? 5, 1), 3600);
}

/** The library writes no recaps, or no provider can. */
export function recapsAreOff(read: WatchCompanionRead): boolean {
    return read.previously.state === "off" && read.lastSeason.state === "off";
}

/** Whether a title page's answer is about the very episode and file it named, which are the ones its Play starts. */
export function isAbout(target: WatchCompanionTarget | undefined, title: { readonly contentId: string; readonly fileId: string }): target is WatchCompanionTarget {
    return target !== undefined && target.contentId === title.contentId && target.fileId === title.fileId;
}

/** Neither empty nor off: there is something to say about it. */
export function isOffered(section: WatchRecapSection | undefined): boolean {
    return section !== undefined && section.state !== "empty" && section.state !== "off";
}

const roundDown = (seconds: number): number => seconds - seconds % POINT_STEP;
/** There can still be something to ask for. */
const isUnwritten = (section: WatchRecapSection | undefined): boolean => section !== undefined && ["not_started", "preparing", "failed"].includes(section.state);

/** What tells one recap from another without its text: the language it was written in, and what it covers. */
const identity = (section: WatchRecapSection | undefined): string => JSON.stringify([section?.language, section?.range, section?.upToSeconds]);

type Permission =
    /** Nothing was read since. `again` is Try Again, which also asks for a recap that failed. */
    | { readonly covers: "given"; readonly again: boolean }
    /** The recap is missing. */
    | { readonly covers: "recap"; readonly point: number | undefined; readonly again: boolean }
    /** The recap is there or on its way, and its translation comes with it. */
    | { readonly covers: "translation"; readonly point: number | undefined };

/** A recap the viewer chose that is not written yet, and the languages that choice has used up. */
interface Choice { point: number | undefined; readonly used: Set<string> }

export interface RecapSource {
    readonly contentId: string;
    readonly fileId: string;
    /** A title page has none. */
    readonly playbackAttemptId?: string;
}

export interface RecapHost {
    readonly session: NativeSession;
    readonly clock: Clock;
    /** The playback now: a reconnect changes its attempt, never its file. */
    source(): RecapSource | undefined;
    /** Reports the player's position and returns the one the server accepted. A title page leaves it out: the server takes the profile's resume point. */
    reportProgress?(): Promise<number | undefined>;
    /** Reads what the screen needs beside the recaps, as part of the same round. */
    afterRead?(signal: AbortSignal): Promise<void>;
    changed(): void;
    /** The server took the title or its recaps away. */
    lost(loss: CompanionLoss): void;
}

/** A read or request that has to be sent again later. */
class TryLater extends Error {
    readonly seconds: number;
    constructor(seconds: number) { super("Not yet"); this.seconds = seconds; }
}

export class RecapReader {
    private readonly host: RecapHost;
    /** The recaps as last read. */
    private readonly sections = new Map<RecapKind, WatchRecapSection>();
    /** The recaps on screen. They fall behind `sections` while the viewer reads: new text never replaces the sentence they are on. */
    private readonly shown = new Map<RecapKind, WatchRecapSection>();
    /** The recaps as written, once the viewer asked for them. Kept apart from `sections`, so neither text replaces the other. */
    private originals: ReadonlyMap<RecapKind, WatchRecapSection> | undefined;
    private original = false;
    private originalLost = false;
    private readonly reading = new Set<RecapKind>();
    private readonly permissions = new Map<RecapKind, Permission>();
    private readonly choices = new Map<RecapKind, Choice>();
    private readonly refused = new Set<RecapKind>();
    /** Recaps the server will not try again yet, with what cancels each wait. */
    private readonly cooldowns = new Map<RecapKind, () => void>();
    /** Until when a busy server wants no request for a recap. */
    private readonly heldBack = new Map<RecapKind, number>();
    private wanted: ReadonlySet<RecapKind> = new Set();
    private point: number | undefined;
    private playTarget: WatchCompanionTarget | undefined;
    private answered = false;
    private readSoFar = false;
    private earlierAvailable = false;
    /** Reading ended without an answer. */
    private unreachable = false;
    private loss: CompanionLoss | undefined;
    private task: AbortController | undefined;
    /** A request for a recap is on its way, and cutting it off could lose it. */
    private sending = false;
    /** The viewer opened something meanwhile, which the next round reads. */
    private startsOver = false;
    private nextRound: number | undefined;
    /** `nextRound` follows a failure, so something newly opened waits for it too. */
    private backingOff = false;

    constructor(host: RecapHost) { this.host = host; }

    // --- what the viewer does ---

    /** The viewer opened these recaps. Opening one again may ask again. */
    want(kinds: readonly RecapKind[]): void {
        const opened = kinds.filter(kind => !this.wanted.has(kind));
        if (opened.length === 0 && kinds.length === this.wanted.size) return;
        this.wanted = new Set(kinds);
        for (const kind of opened) this.permit(kind, false);
        for (const kind of KINDS) if (!this.wanted.has(kind)) { this.permissions.delete(kind); this.choices.delete(kind); }
        if (opened.includes("so_far")) this.setPoint(undefined);
        if (opened.includes("so_far") || opened.includes("last_season")) this.originals = undefined;
        this.unreachable = false;
        this.run();
    }

    /** The viewer pressed Try Again. */
    retry(kind: RecapKind): void {
        if (this.status(kind) !== "retry") return;
        this.permit(kind, true);
        this.unreachable = false;
        if (kind === "so_far") this.setPoint(undefined);
        this.run();
        this.host.changed();
    }

    /** Switches translated recaps to the language they were written in, and back. */
    showOriginal(original: boolean): void {
        this.originalLost = false;
        this.original = original;
        if (!original || this.originals !== undefined) for (const kind of KINDS) this.updateShown(kind, true);
        this.run();
        this.host.changed();
    }

    /** The app left the screen: nothing is asked for while nobody looks. */
    suspend(): void { this.stop(); }

    resume(): void { if (this.task === undefined) this.run(); }

    /** While the viewer reads a recap its text stays as it is. */
    setReading(kind: RecapKind, reading: boolean): void {
        if (reading) this.reading.add(kind);
        else if (this.reading.delete(kind)) {
            const before = this.shown.get(kind);
            this.updateShown(kind);
            if (this.shown.get(kind) !== before) this.host.changed();
        }
    }

    /** Playback moved back before the server accepted the position So far was to cover. The next round reports the new one. */
    movedBack(): void {
        if (this.wanted.has("so_far") && this.point === undefined && this.task !== undefined) this.run();
    }

    /** Drops So far when its text goes past `position`. True when nothing is left of it. */
    dropSoFar(position: number): boolean {
        const covered = Math.max(this.shown.get("so_far")?.upToSeconds ?? 0, this.sections.get("so_far")?.upToSeconds ?? 0, this.roundedPoint ?? 0);
        // The clock of a paused player can settle a moment earlier.
        if (covered <= position + 0.5) return false;
        this.forgetSoFar();
        this.setPoint(undefined);
        if (this.permissions.get("so_far")?.covers === "given") {
            if (this.task !== undefined) this.run();
            return false;
        }
        this.permissions.delete("so_far");
        this.choices.delete("so_far");
        return true;
    }

    private forgetSoFar(): void {
        this.shown.delete("so_far");
        this.sections.delete("so_far");
        this.originals = undefined;
    }

    destroy(): void {
        this.stop();
        for (const cancel of this.cooldowns.values()) cancel();
        this.cooldowns.clear();
    }

    private permit(kind: RecapKind, again: boolean): void {
        this.permissions.set(kind, { covers: "given", again });
        this.choices.delete(kind);
        this.refused.delete(kind);
    }

    private setPoint(point: number | undefined): void {
        this.point = point;
        this.readSoFar = false;
    }

    // --- what the screen shows ---

    status(kind: RecapKind): RecapStatus {
        if (this.sentences(kind).length > 0) return "ready";
        if (this.loss !== undefined) return this.loss === "off" ? "off" : "failed";
        if (kind === "so_far" && this.point !== undefined && this.point < EARLIEST_POINT) return "too_early";
        const failed: RecapStatus = this.cooldowns.has(kind) ? "failed" : "retry";
        const section = this.sections.get(kind);
        // A title page's answer leaves out what has nothing to recap.
        if (section === undefined) return this.unreachable || this.refused.has(kind) ? failed : this.playTarget === undefined ? "loading" : "empty";
        switch (section.state) {
            case "preparing": return this.unreachable ? "retry" : "writing";
            // It is being asked for, until the server says no.
            case "not_started": return this.refused.has(kind) || this.unreachable ? failed : this.wanted.has(kind) ? "writing" : "loading";
            case "failed": return failed;
            case "off": return "off";
            case "empty": return section.reason === "no_subtitles" ? "no_subtitles" : "empty";
            // Last season sends its text only once it is opened.
            case "ready": return this.unreachable ? "retry" : "loading";
        }
    }

    sentences(kind: RecapKind): readonly WatchRecapSentence[] { return this.shown.get(kind)?.sentences ?? []; }

    section(kind: RecapKind): WatchRecapSection | undefined { return this.sections.get(kind); }

    /** What Play starts, as a title page's last answer named it. */
    get target(): WatchCompanionTarget | undefined { return this.playTarget; }

    /** The first round is over, whatever came of it. */
    get hasAnswered(): boolean { return this.answered; }

    /** The server took the title or its recaps away. */
    get isLost(): boolean { return this.loss !== undefined; }

    /** The viewer wants the text as written. It shows once it is there. */
    get showsOriginal(): boolean { return this.original; }
    get loadsOriginal(): boolean { return this.original && this.originals === undefined; }
    get originalFailed(): boolean { return this.originalLost; }

    get hasEarlierEpisodes(): boolean { return this.earlierAvailable; }

    /** What So far covers: the point its text stands for, else the one it is read for. */
    get soFarPoint(): number | undefined { return this.shown.get("so_far")?.upToSeconds ?? this.roundedPoint; }

    private get roundedPoint(): number | undefined {
        const point = this.point ?? (this.playTarget === undefined ? undefined : Math.floor(this.playTarget.resumeSeconds));
        return point === undefined ? undefined : roundDown(point);
    }

    private get isTitlePage(): boolean { return this.host.reportProgress === undefined; }

    /** The point a newer So far is being written for while an older one shows. */
    get writesSoFarUpTo(): number | undefined {
        const section = this.sections.get("so_far");
        if (this.status("so_far") !== "ready" || section?.exact !== false || (section.state !== "preparing" && section.state !== "not_started")) return undefined;
        return this.refused.has("so_far") || this.unreachable ? undefined : this.roundedPoint;
    }

    /** The newer So far stays unwritten: the older one is all there is. */
    get newerSoFarFailed(): boolean {
        const section = this.sections.get("so_far");
        return this.status("so_far") === "ready" && section?.exact === false && (section.state === "failed" || this.refused.has("so_far") || this.unreachable);
    }

    translationNote(kind: RecapKind): TranslationNote | undefined {
        const section = this.sections.get(kind);
        if (section?.translation === undefined || this.sentences(kind).length === 0) return undefined;
        switch (section.translation.state) {
            case "ready":
                if (this.original && this.originals !== undefined) return { state: "original" };
                return section.language === undefined ? undefined : { state: "translated", from: section.language };
            case "failed": return { state: "failed" };
            case "preparing": return { state: this.unreachable ? "failed" : "translating" };
            case "not_started": return { state: this.refused.has(kind) || this.unreachable ? "failed" : "translating" };
        }
    }

    /** The text shows and nothing is on its way to replace it. */
    isSettled(kind: RecapKind): boolean {
        if (this.status(kind) !== "ready" || this.translationNote(kind)?.state === "translating") return false;
        return kind !== "so_far" || (this.readSoFar && this.writesSoFarUpTo === undefined);
    }

    // --- requests ---

    private stop(): void {
        this.task?.abort();
        this.task = undefined;
        this.sending = false;
        this.startsOver = false;
    }

    private run(): void {
        if (this.sending && this.wanted.size > 0) {
            this.startsOver = true;
            return;
        }
        this.stop();
        if (this.wanted.size === 0 || this.loss === "denied") return;
        if (!this.backingOff) this.nextRound = undefined;
        const task = new AbortController();
        this.task = task;
        void this.follow(task.signal).then(() => { if (this.task === task) this.task = undefined; });
    }

    private async follow(signal: AbortSignal): Promise<void> {
        let failures = 0;
        for (;;) {
            try {
                if (this.nextRound !== undefined) await sleep(this.host.clock, Math.max(0, this.nextRound - this.host.clock.now()), signal, () => new ApiError({ kind: "aborted" }));
                const wait = await this.round(signal);
                failures = 0;
                this.backingOff = false;
                this.nextRound = wait === undefined ? undefined : this.host.clock.now() + wait * 1000;
                this.answered = true;
                this.host.changed();
                if (wait === undefined) return;
            } catch (error) {
                if (signal.aborted) return;
                const loss = lossOf(error);
                if (loss !== undefined) return this.lose(loss);
                failures++;
                this.answered = true;
                if (failures >= MAX_FAILURES) {
                    this.unreachable = true;
                    this.permissions.clear();
                    this.choices.clear();
                    if (this.loadsOriginal) this.keepTranslation();
                    this.host.changed();
                    return;
                }
                this.nextRound = this.host.clock.now() + Math.max(failures * 2, error instanceof TryLater ? error.seconds : busySeconds(error) ?? 0) * 1000;
                this.backingOff = true;
            }
        }
    }

    /** Nothing read so far may stay on screen or in memory. */
    private lose(loss: CompanionLoss): void {
        this.loss = loss;
        this.answered = true;
        this.shown.clear();
        this.sections.clear();
        this.originals = undefined;
        this.permissions.clear();
        this.choices.clear();
        this.host.lost(loss);
    }

    private async call<T>(spec: AuthorizedSpec<T>, signal: AbortSignal): Promise<T> {
        const answer = await this.host.session.call({ ...spec, signal });
        check(signal);
        return answer;
    }

    /** One read, and the requests it shows are missing. Returns the seconds to wait before the next, or undefined when there is nothing to wait for. */
    private async round(signal: AbortSignal): Promise<number | undefined> {
        if (!this.isTitlePage && this.wanted.has("so_far") && this.point === undefined) {
            // The server recaps up to a position it has accepted.
            const position = await this.accepted(signal);
            this.setPoint(Math.floor(Math.min(Math.max(position, 0), 1_000_000)));
        }
        if (!this.isTitlePage && this.wanted.size === 1 && this.wanted.has("so_far") && (this.point ?? 0) < EARLIEST_POINT) return undefined;
        const answer = await this.read(false, signal);
        this.unreachable = false;
        this.loss = undefined;
        this.apply(answer);
        if (this.wanted.has("so_far")) this.readSoFar = true;
        this.host.changed();
        const wait = await this.askForMissing(signal);
        if (this.startsOver) {
            this.startsOver = false;
            return 0;
        }
        if (this.loadsOriginal && !await this.readOriginals(signal)) return 1;
        const writing = Array.from(this.wanted).some(kind => this.sections.get(kind)?.state === "preparing" || this.sections.get(kind)?.translation?.state === "preparing");
        const next = wait ?? (writing ? 3 : undefined);
        try {
            await this.host.afterRead?.(signal);
        } catch (error) {
            // The recap itself was read. One being written is waited for, whatever else fails meanwhile, and the next round tries the rest again.
            if (next === undefined || signal.aborted || lossOf(error) !== undefined) throw error;
        }
        return next;
    }

    private async read(original: boolean, signal: AbortSignal): Promise<WatchCompanionRead> {
        const { contentId, fileId } = this.source();
        const at = this.wanted.has("so_far") && this.point !== undefined && this.point >= EARLIEST_POINT ? this.point : undefined;
        const answer = await this.call(watch.companion({
            contentId, fileId, appLanguage: shownLanguage(), ...(original ? { original } : {}),
            ...(this.wanted.has("last_season") ? { open: "last_season" as const } : {}),
            ...(this.isTitlePage ? { titlePage: true as const } : at === undefined ? {} : { atSeconds: at }),
        }), signal);
        if (recapsAreOff(answer)) throw new RecapsOff();
        if (this.isTitlePage) {
            if (!isAbout(answer.target, { contentId, fileId })) throw new OtherTitle();
            this.playTarget = answer.target;
            const covered = Math.max(this.shown.get("so_far")?.upToSeconds ?? 0, this.sections.get("so_far")?.upToSeconds ?? 0);
            // The resume point moved back, as after watching elsewhere. Text from past it goes even while it is read.
            if (covered > answer.target.resumeSeconds + 0.5) this.forgetSoFar();
        }
        return answer;
    }

    /** False when the original is of another recap than the one that shows, as after the viewer watched on elsewhere. Then the usual read comes first. */
    private async readOriginals(signal: AbortSignal): Promise<boolean> {
        const point = this.roundedPoint;
        let answer: WatchCompanionRead;
        try {
            answer = await this.read(true, signal);
        } catch (error) {
            if (signal.aborted || lossOf(error) !== undefined) throw error;
            this.keepTranslation();
            return true;
        }
        const originals = new Map([["previously", answer.previously], ["last_season", answer.lastSeason]] as [RecapKind, WatchRecapSection][]);
        if (answer.soFar !== undefined) originals.set("so_far", answer.soFar);
        // A recap that shows needs the text of that same recap. One still being written has nothing to pair yet.
        const isAnother = (kind: RecapKind): boolean => {
            const section = this.sections.get(kind), original = originals.get(kind);
            return section?.state === "ready" && (identity(section) !== identity(original) || (section.sentences.length > 0 && original?.sentences.length === 0));
        };
        if (this.roundedPoint !== point || Array.from(this.wanted).some(isAnother) || (this.wanted.has("so_far") && answer.soFar?.upToSeconds !== this.sections.get("so_far")?.upToSeconds)) {
            this.keepTranslation();
            return false;
        }
        this.originals = originals;
        for (const kind of KINDS) this.updateShown(kind, true);
        this.host.changed();
        return true;
    }

    /** The original did not come. The sentence the viewer is on stays. */
    private keepTranslation(): void {
        this.original = false;
        this.originalLost = true;
        for (const kind of KINDS) this.updateShown(kind);
    }

    private source(): RecapSource {
        const source = this.host.source();
        if (source === undefined) throw new TryLater(2);
        return source;
    }

    private async accepted(signal: AbortSignal): Promise<number> {
        const position = await this.host.reportProgress?.();
        check(signal);
        if (position === undefined) throw new TryLater(2);
        return position;
    }

    private apply(answer: WatchCompanionRead): void {
        const before = this.outline();
        const languages = new Map(Array.from(this.sections, ([kind, section]) => [kind, section.language]));
        this.earlierAvailable = answer.earlierAvailable;
        this.sections.set("previously", answer.previously);
        // A closed Last season answers without its text.
        this.sections.set("last_season", answer.lastSeason);
        if (this.wanted.has("so_far")) {
            if (answer.soFar === undefined) this.sections.delete("so_far");
            else this.sections.set("so_far", answer.soFar);
        }
        // The original of a recap that has changed since is read again.
        if (this.outline() !== before) this.originals = undefined;
        for (const kind of this.wanted) this.settlePermission(kind);
        for (const kind of KINDS) {
            const section = this.sections.get(kind);
            const old = languages.get(kind);
            // Try Again waited for the other language.
            if (old !== undefined && section?.language !== undefined && section.language !== old) this.startCooldown(kind, undefined);
            if (section?.state === "failed") this.startCooldown(kind, section.retryAfterSeconds);
            this.updateShown(kind);
        }
    }

    /** Which recaps were read, without their text. */
    private outline(): string {
        return JSON.stringify(Array.from(this.wanted, kind => [this.sections.get(kind)?.state, identity(this.sections.get(kind))]));
    }

    private updateShown(kind: RecapKind, viewerAsked = false): void {
        const current = (this.original ? this.originals?.get(kind) : undefined) ?? this.sections.get(kind);
        if (current === undefined || current.sentences.length === 0) {
            // Only the sentence being read can outlive a response without text.
            if (!this.reading.has(kind)) this.shown.delete(kind);
            return;
        }
        const old = this.shown.get(kind);
        // What shows stays until the original is there, or is known not to come.
        if (!viewerAsked && this.loadsOriginal && old !== undefined) return;
        if (!viewerAsked && this.reading.has(kind) && old !== undefined && JSON.stringify(old.sentences) !== JSON.stringify(current.sentences)) return;
        this.shown.set(kind, current);
    }

    // --- asking ---

    private place(kind: RecapKind): number | undefined { return kind === "so_far" ? this.roundedPoint : undefined; }

    /** Follows a permission through the read that just came. A recap that is missing without one waits for the viewer. */
    private settlePermission(kind: RecapKind): void {
        const section = this.sections.get(kind);
        this.settleChoice(kind, section);
        const permission = section === undefined ? undefined : this.permissionAfter(kind, section);
        this.setPermission(kind, permission);
        // A recap that is still to be asked for uses its language up then.
        if (permission?.covers !== "recap") this.useUp(kind, section?.language);
        const missing = section?.state === "not_started" || (section?.state === "ready" && section.translation?.state === "not_started");
        if (missing && permission === undefined) this.refused.add(kind);
        else this.refused.delete(kind);
    }

    private setPermission(kind: RecapKind, permission: Permission | undefined): void {
        if (permission === undefined) this.permissions.delete(kind);
        else this.permissions.set(kind, permission);
    }

    private useUp(kind: RecapKind, language: string | undefined): void {
        if (language !== undefined) this.choices.get(kind)?.used.add(language);
    }

    /** Gives the permission again when the recap has turned to another language, and takes it away for one it was already asked for in. */
    private settleChoice(kind: RecapKind, section: WatchRecapSection | undefined): void {
        const point = this.place(kind);
        const given = this.permissions.get(kind)?.covers === "given";
        let choice = this.choices.get(kind);
        if (given) {
            choice ??= { point, used: new Set() };
            choice.point = point;
        } else if (choice?.point !== point) choice = undefined;
        if (choice === undefined) {
            this.choices.delete(kind);
            return;
        }
        if (choice.used.size > 0 && section?.language !== undefined && !choice.used.has(section.language)) {
            const covers = this.permissions.get(kind)?.covers;
            if (covers !== "given" && covers !== "recap") this.permissions.set(kind, { covers: "recap", point, again: false });
        } else if (choice.used.size > 0 && section?.state === "not_started") this.permissions.delete(kind);
        if (isUnwritten(section)) this.choices.set(kind, choice);
        else this.choices.delete(kind);
    }

    private permissionAfter(kind: RecapKind, section: WatchRecapSection): Permission | undefined {
        const point = this.place(kind);
        const held = this.permissions.get(kind);
        if (held === undefined || (held.covers !== "given" && held.point !== point)) return undefined;
        const asks = held.covers !== "translation";
        const again = held.covers !== "translation" && held.again;
        switch (section.state) {
            case "not_started": return asks ? { covers: "recap", point, again } : undefined;
            case "failed": return again ? { covers: "recap", point, again } : undefined;
            case "preparing": return { covers: "translation", point };
            case "ready": return section.translation?.state === "not_started" ? { covers: "translation", point } : undefined;
            default: return undefined;
        }
    }

    private async askForMissing(signal: AbortSignal): Promise<number | undefined> {
        let wait: number | undefined;
        for (const kind of KINDS) {
            const held = this.wanted.has(kind) ? this.permissions.get(kind) : undefined;
            const asksForRecap = held?.covers === "recap";
            if (held === undefined || held.covers === "given" || (!asksForRecap && this.sections.get(kind)?.state !== "ready")) continue;
            // The server was too busy a moment ago. The recap is read on until it may be asked for.
            if ((this.heldBack.get(kind) ?? 0) > this.host.clock.now()) {
                wait = Math.max(wait ?? 0, 3);
                continue;
            }
            const request = await this.prepare(kind, signal);
            // From here it may have been sent, so it is not sent again.
            this.setPermission(kind, asksForRecap ? { covers: "translation", point: held.point } : undefined);
            this.useUp(kind, this.sections.get(kind)?.language);
            this.sending = true;
            try {
                const answer = await this.call(watch.requestRecap(request), signal);
                // Opened again meanwhile, it is another choice.
                if (this.permissions.get(kind)?.covers !== "given") {
                    // The server may have turned to another language since the read.
                    this.useUp(kind, answer.section.language);
                    if (!isUnwritten(answer.section)) this.choices.delete(kind);
                    // An answer can say that it failed, like a read.
                    if (asksForRecap) this.setPermission(kind, this.permissionAfter(kind, answer.section));
                }
                const writing = answer.section.state === "preparing" || answer.section.translation?.state === "preparing";
                wait = Math.max(wait ?? 0, writing ? answer.retryAfterSeconds ?? 3 : 0);
            } catch (error) {
                if (signal.aborted || lossOf(error) !== undefined) throw error;
                const busy = busySeconds(error);
                if (busy !== undefined) {
                    this.startCooldown(kind, Math.ceil(busy));
                    this.heldBack.set(kind, this.host.clock.now() + busy * 1000);
                }
                // Opened again meanwhile, it has a new permission.
                if (this.permissions.get(kind)?.covers !== "given") {
                    this.permissions.delete(kind);
                    this.refused.add(kind);
                }
            } finally {
                // `stop()` has cleared it for a task that was cancelled.
                if (!signal.aborted) this.sending = false;
            }
            if (this.startsOver) break;
        }
        return wait;
    }

    /** The server writes only for a playback, and only up to a position, it has accepted, so the player first reports where it is. */
    private async prepare(kind: RecapKind, signal: AbortSignal): Promise<RecapRequest> {
        if (this.isTitlePage) {
            const { contentId, fileId } = this.source();
            return { contentId, fileId, appLanguage: shownLanguage(), kind };
        }
        const position = await this.accepted(signal);
        const { contentId, fileId, playbackAttemptId } = this.source();
        if (playbackAttemptId === undefined) throw new TryLater(2);
        const request = { contentId, fileId, playbackAttemptId, appLanguage: shownLanguage() };
        if (kind !== "so_far") return { ...request, kind };
        if (this.point === undefined || Math.abs(position - this.point) >= POINT_DRIFT_SECONDS) {
            // Playback has moved on and nothing was sent: read for the new point. A new language is asked for where playback is now.
            if ((this.choices.get("so_far")?.used.size ?? 0) > 0) this.permissions.set("so_far", { covers: "given", again: false });
            this.setPoint(undefined);
            throw new TryLater(1);
        }
        return { ...request, kind, atSeconds: this.point };
    }

    private startCooldown(kind: RecapKind, seconds: number | undefined): void {
        this.cooldowns.get(kind)?.();
        this.cooldowns.delete(kind);
        if (seconds === undefined || seconds <= 0) return;
        this.cooldowns.set(kind, this.host.clock.schedule(() => {
            this.cooldowns.delete(kind);
            this.host.changed();
        }, Math.min(seconds, 3600) * 1000));
    }
}

/** A cancelled task takes nothing from an answer that still came. */
function check(signal: AbortSignal): void {
    if (signal.aborted) throw new ApiError({ kind: "aborted" });
}
