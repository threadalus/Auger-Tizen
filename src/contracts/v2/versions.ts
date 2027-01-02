// Which media version Details shows by default, and how versions are named.
// Ported from silo-apple DetailVersionSelection, PlaybackEditions and DetailPlaybackFormatting
// (d06d51e58b2ac1616a19f704de9b0baf11119030, 7bb5181b16fbef2517a0f082bf61731157d2fd33).
// The server owns the order of cuts and of the files within one; the stored resolution cap is the
// one device-side input. HDR, codec, size and name play no part.

import { audioCodec } from "../../player/trackLabels.ts";
import type { WatchDetail } from "./catalog.ts";

export interface RankedVersion {
    readonly fileId: string;
    readonly resolution?: string | undefined;
    /** The cut (`edition_key`); absent names the unnamed one. */
    readonly editionKey?: string | undefined;
    /** Display name of the cut (`edition_raw`). */
    readonly editionRaw?: string | undefined;
    /** Which part of a multi-part presentation this file is; absent for a single file. */
    readonly presentationPartIndex?: number | undefined;
}

/** One `playback_variants` entry: its cut and the files of its parts, in part order. */
export interface PlaybackVariant {
    readonly editionKey?: string | undefined;
    readonly editionRaw?: string | undefined;
    readonly fileIds: readonly string[];
    readonly multipart?: boolean;
}

/** Where Details last played this title (`user_data`), any explicit Edition pick, and the server's order of cuts. */
export interface EditionContext {
    readonly editionId?: string | undefined;
    readonly lastEditionKey?: string | undefined;
    readonly variants?: readonly PlaybackVariant[] | undefined;
}

/** The label of a version with no named edition (PlaybackEditions.standardLabel); translate where shown. */
export const STANDARD_EDITION_LABEL = "Standard";

export interface Edition<T extends RankedVersion> {
    readonly id: string;
    readonly label: string;
    readonly versions: readonly T[];
}

export interface VersionFormat {
    readonly resolution?: string | undefined;
    readonly codecVideo?: string | undefined;
    readonly codecAudio?: string | undefined;
    readonly hdr?: boolean | undefined;
    readonly dolbyVision?: string | undefined;
}

/** Stored quality ids Apple recognises; anything else reads as Auto. */
const CAP_IDS = new Set(["1080p-high", "1080p-medium", "1080p", "1080p-8", "720p-high", "720p-medium", "720p", "480p", "328p"]);
const CAP_BONUS = 100;
const OVER_CAP_PENALTY = 50;
const RANK_WEIGHT = 10;

/** 5 for 4320p or 8K, 4 for 2160p or 4K, 3 for 1080p, 2 for 720p, 1 for 480p, otherwise 0. */
function resolutionRank(value: string | undefined): number {
    const text = value?.toLowerCase() ?? "";
    if (text.includes("4320") || text.includes("8k")) return 5;
    if (text.includes("2160") || text.includes("4k")) return 4;
    if (text.includes("1080")) return 3;
    if (text.includes("720")) return 2;
    if (text.includes("480")) return 1;
    return 0;
}

/** Legacy 4K-top rank kept for `startVersion` (Next Up, On Deck, shuffle) so 8K does not silently displace 4K there. */
function startResolutionRank(value: string | undefined): number {
    const text = value?.toLowerCase() ?? "";
    if (text.includes("2160") || text.includes("4k")) return 4;
    if (text.includes("1080")) return 3;
    if (text.includes("720")) return 2;
    if (text.includes("480")) return 1;
    return 0;
}

/** The stored quality as a cap, or undefined when it caps nothing (Auto, 4K and unknown ids). */
function capQuality(stored: string | undefined): string | undefined {
    const lowered = (stored ?? "").trim().toLowerCase();
    const id = lowered === "420p" ? "328p" : lowered;
    return CAP_IDS.has(id) ? id : undefined;
}

/**
 * The cap a start ranks by (silo-apple `PlaybackSessionBridge.normalizedQualityPreference`). Unlike Details,
 * only Auto and unknown ids drop: 2160p, 4K and UHD stay a rank-4 cap that every file of known resolution fits.
 */
function startCap(stored: string | undefined): string | undefined {
    const lowered = (stored ?? "").trim().toLowerCase();
    return lowered === "2160p" || lowered === "4k" || lowered === "uhd" ? "2160p" : capQuality(stored);
}

function score(version: RankedVersion, cap: string | undefined): number {
    const rank = startResolutionRank(version.resolution);
    let total = rank * RANK_WEIGHT;
    if (cap !== undefined) {
        const capRank = startResolutionRank(cap);
        if (rank > 0 && rank <= capRank) total += CAP_BONUS;
        else if (rank > capRank) total -= OVER_CAP_PENALTY;
    }
    return total;
}

/** The highest-scoring file; the first listed wins a tie, as Swift's max(by:) does. */
function highestScoring<T extends RankedVersion>(versions: readonly T[], cap: string | undefined): T | undefined {
    let best: T | undefined;
    let bestScore = 0;
    for (const version of versions) {
        const next = score(version, cap);
        if (best === undefined || next > bestScore) {
            best = version;
            bestScore = next;
        }
    }
    return best;
}

/** Edition ids are trimmed, lowercased keys; the unnamed cut is "". */
function editionId(key: string | undefined): string {
    return (key ?? "").trim().toLowerCase();
}

function editionLabelOf(raw: string | undefined): string {
    const trimmed = raw?.trim();
    return trimmed ? trimmed : STANDARD_EDITION_LABEL;
}

/**
 * The title's cuts in the server's order (silo-apple `PlaybackEditions.editions`): `playback_variants`
 * order when the server sends it, else first appearance in `versions`. A variant's files are only those
 * `versions` lists. Within a cut the files keep their `versions` order.
 */
export function editions<T extends RankedVersion>(versions: readonly T[], variants?: readonly PlaybackVariant[]): Edition<T>[] {
    const byId = new Map<string, { readonly version: T; readonly index: number }>();
    versions.forEach((version, index) => { if (!byId.has(version.fileId)) byId.set(version.fileId, { version, index }); });
    const groups = new Map<string, { label: string; readonly files: T[]; readonly seen: Set<string> }>();
    const placed = new Set<string>();
    const explicitCuts = new Set<string>();
    const add = (id: string, version: T, label: string): void => {
        let group = groups.get(id);
        if (group === undefined) { group = { label, files: [], seen: new Set() }; groups.set(id, group); }
        if (!group.seen.has(version.fileId)) { group.seen.add(version.fileId); group.files.push(version); }
        placed.add(version.fileId);
    };
    const byEdition = new Map<string, T[]>();
    for (const version of versions) {
        const id = editionId(version.editionKey);
        const list = byEdition.get(id);
        if (list === undefined) byEdition.set(id, [version]); else list.push(version);
    }
    for (const variant of variants ?? []) {
        const id = editionId(variant.editionKey);
        const label = variant.editionRaw?.trim()
            ? variant.editionRaw.trim()
            : editionLabelOf(byEdition.get(id)?.[0]?.editionRaw);
        if (variant.fileIds.length > 0) {
            explicitCuts.add(id);
            for (const fileId of variant.fileIds) {
                const entry = byId.get(fileId);
                if (entry !== undefined) add(id, entry.version, label);
            }
        } else if (!explicitCuts.has(id)) {
            for (const version of byEdition.get(id) ?? []) {
                if (!placed.has(version.fileId)) add(id, version, label);
            }
        }
    }
    for (const version of versions) {
        const id = editionId(version.editionKey);
        if (!placed.has(version.fileId) && !explicitCuts.has(id)) add(id, version, editionLabelOf(version.editionRaw));
    }
    return [...groups].map(([id, group]) => ({
        id,
        label: group.label,
        versions: group.files.slice().sort((a, b) => (byId.get(a.fileId)?.index ?? 0) - (byId.get(b.fileId)?.index ?? 0)),
    }));
}

/** DetailPlaybackFormatting.currentEdition (silo-apple b4e4855e). */
export function currentEdition<T extends RankedVersion>(versions: readonly T[], currentVersion: T | undefined, variants?: readonly PlaybackVariant[]): Edition<T> | undefined {
    const cuts = editions(versions, variants);
    if (currentVersion !== undefined) {
        const matched = cuts.find(cut => cut.versions.some(version => version.fileId === currentVersion.fileId));
        if (matched !== undefined) return matched;
    }
    return cuts[0];
}

/** DetailPlaybackFormatting.versionSelectorVersions (silo-apple b4e4855e): the current edition's files, else every file. */
export function versionSelectorVersions<T extends RankedVersion>(versions: readonly T[], currentVersion: T | undefined, variants?: readonly PlaybackVariant[]): readonly T[] {
    return currentEdition(versions, currentVersion, variants)?.versions ?? versions;
}

/**
 * Auto within one cut: the first known-resolution first-part file in server order that fits the cap, else
 * the closest one above it. A file of unknown resolution plays only when nothing else can.
 */
function autoFile<T extends RankedVersion>(files: readonly T[], cap: number | undefined): T | undefined {
    const firstParts = files.filter(file => (file.presentationPartIndex ?? 1) <= 1);
    const candidates = firstParts.length === 0 ? files : firstParts;
    const known = candidates.filter(file => resolutionRank(file.resolution) > 0);
    if (known.length === 0) return candidates[0];
    if (cap === undefined) return known[0];
    const fits = known.find(file => resolutionRank(file.resolution) <= cap);
    if (fits !== undefined) return fits;
    const lowest = Math.min(...known.map(file => resolutionRank(file.resolution)));
    return known.find(file => resolutionRank(file.resolution) === lowest);
}

/**
 * The selected file, else Auto within an explicit edition pick (`editionId`), else the last-played file,
 * else Auto within the cut last played (`lastEditionKey`) or, with none, the server's recommended cut
 * (`playback_variants[0]`, else the first in `versions`).
 */
export function displayVersion<T extends RankedVersion>(versions: readonly T[], selectedFileId: string | undefined, lastFileId: string | undefined, preferredQuality: string | undefined, context: EditionContext = {}): T | undefined {
    const selected = selectedFileId === undefined ? undefined : versions.find(version => version.fileId === selectedFileId);
    if (selected !== undefined) return selected;
    const cuts = editions(versions, context.variants);
    const chosenCut = context.editionId === undefined ? undefined : cuts.find(cut => cut.id === editionId(context.editionId));
    if (chosenCut !== undefined) {
        const cap = resolutionRank(startCap(preferredQuality));
        return autoFile(chosenCut.versions, cap > 0 ? cap : undefined);
    }
    const last = lastFileId === undefined ? undefined : versions.find(version => version.fileId === lastFileId);
    if (last !== undefined) return last;
    const lastCut = context.lastEditionKey === undefined ? undefined : cuts.find(cut => cut.id === editionId(context.lastEditionKey));
    const current = lastCut ?? cuts[0];
    const cap = resolutionRank(startCap(preferredQuality));
    return current === undefined ? undefined : autoFile(current.versions, cap > 0 ? cap : undefined);
}

export function only4K(detail: WatchDetail): boolean {
    return detail.versions.length > 0 && detail.versions.every(file => resolutionRank(file.resolution) >= 4);
}

/** DetailVersionSelection.channelVersion (silo-apple 14e9931d). Align the chosen file's end with the scheduled file's end. */
export function channelVersion(detail: WatchDetail, scheduledId: string, quality: string) {
    const { versions, playbackVariants } = detail;
    const scheduled = versions.find(file => file.fileId === scheduledId);
    if (!scheduled?.durationSeconds) return undefined;
    const cut = editions(versions, playbackVariants).find(group => group.versions.includes(scheduled));
    if (!cut) return undefined;
    const parts = new Set(playbackVariants?.filter(variant => variant.multipart).flatMap(variant => variant.fileIds));
    const eligible = cut.versions.filter(file => file.durationSeconds > 0 && Math.abs(file.durationSeconds - scheduled.durationSeconds) <= 5
        && (file.presentationPartTotal ?? 1) <= 1 && (file.presentationPartIndex ?? 1) <= 1 && !parts.has(file.fileId));
    const cap = resolutionRank(startCap(quality));
    const chosen = autoFile(eligible, cap > 0 ? cap : undefined);
    return chosen && { fileId: chosen.fileId, offset: chosen.durationSeconds - scheduled.durationSeconds };
}

/**
 * Whether the position saved in `user_data` belongs to the cut of `file` (silo-apple
 * `DetailVersionSelection.savedPositionIsInEdition`). True when either side is unknown; a last-played cut
 * the listed versions don't hold is another cut.
 */
export function savedPositionIsInEdition<T extends RankedVersion>(file: T | undefined, versions: readonly T[], lastFileId: string | undefined, lastEditionKey: string | undefined, variants?: readonly PlaybackVariant[]): boolean {
    if (file === undefined) return true;
    const cuts = editions(versions, variants);
    const played = cuts.find(cut => cut.versions.some(version => version.fileId === lastFileId))
        ?? (lastEditionKey === undefined ? undefined : cuts.find(cut => cut.id === editionId(lastEditionKey)));
    if (played === undefined) return lastEditionKey === undefined;
    return played.versions.some(version => version.fileId === file.fileId);
}

/**
 * The file a next-episode, On Deck or shuffle pick starts (silo-apple `PlaybackSessionBridge.selectVersion`,
 * called with no requested file). The best file at or under the cap wins, then the last-played file, then the
 * best-ranked file. Unlike `displayVersion`, the last-played file never outranks a file that fits the cap.
 */
export function startVersion<T extends RankedVersion>(versions: readonly T[], lastFileId: string | undefined, preferredQuality: string | undefined): T | undefined {
    const cap = startCap(preferredQuality);
    const capRank = startResolutionRank(cap);
    const fitting = cap === undefined ? [] : versions.filter(version => startResolutionRank(version.resolution) > 0 && startResolutionRank(version.resolution) <= capRank);
    if (fitting.length > 0) return highestScoring(fitting, cap);
    return (lastFileId === undefined ? undefined : versions.find(version => version.fileId === lastFileId)) ?? highestScoring(versions, cap);
}

function present(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function videoCodec(codec: string | undefined): string | undefined {
    const lowered = present(codec)?.toLowerCase();
    if (lowered === undefined) return undefined;
    if (/hevc|h265/.test(lowered)) return "HEVC";
    if (lowered.includes("av1")) return "AV1";
    if (/avc|h264/.test(lowered)) return "H.264";
    return lowered.toUpperCase();
}

function dynamicRange(version: VersionFormat): string | undefined {
    if (present(version.dolbyVision) !== undefined) return "DV";
    return version.hdr === true ? "HDR" : undefined;
}

function join(parts: readonly (string | undefined)[]): string {
    return parts.filter(part => part !== undefined).join(" · ");
}

/** "2160p · HEVC · DV · EAC3": the picker's row title. Empty when the file publishes none of these. */
export function versionLabel(version: VersionFormat): string {
    return join([present(version.resolution), videoCodec(version.codecVideo), dynamicRange(version), audioCodec(present(version.codecAudio))]);
}

/** "2160p · HDR": the resting Version summary. */
export function compactVersionLabel(version: VersionFormat): string {
    return join([present(version.resolution), dynamicRange(version)]);
}
