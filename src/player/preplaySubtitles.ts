import type { CatalogSubtitleTrack, SubtitleIntent, SubtitlePreferences, SubtitleSignature } from "../contracts/v2/preplaySubtitles.ts";
import { isBitmapFormat, titleIndicatesCommentary, titleIndicatesHearingImpaired } from "./trackLabels.ts";
import type { SubtitleTrack } from "../contracts/v2/playback.ts";

const normalized = (value: string | undefined): string => value?.trim().toLowerCase() ?? "";
export function language(value: string | undefined): string {
    try { const locale = new Intl.Locale((value ?? "").trim().replace(/_/g, "-")); return (locale.language ?? "und") === "und" ? "" : locale.toString().toLowerCase(); }
    catch { return ""; }
}

export function matchesSubtitle(track: SubtitleSignature, signature: SubtitleSignature): boolean {
    return track.source === signature.source && language(track.language) === language(signature.language) && normalized(track.codec) === normalized(signature.codec)
        && (!signature.label || normalized(track.label) === normalized(signature.label)) && track.forced === signature.forced && track.hearingImpaired === signature.hearingImpaired;
}

/** A commentary transcribes the commentary, not the film, so a saved choice never crosses between the two. No label counts as the film's. */
const sameRole = (track: SubtitleSignature, signature: SubtitleSignature | undefined): boolean => titleIndicatesCommentary(track.label) === titleIndicatesCommentary(signature?.label);

/** PlaybackPrefsResolver.normalizedCodec uses exact aliases because a title can also name a format. */
function savedFormat(codec: string | undefined): string {
    const format = normalized(codec);
    switch (format) {
        case "srt": return "subrip";
        case "vtt": return "webvtt";
        case "tx3g": return "mov_text";
        case "pgs": case "pgssub": case "sup": return "hdmv_pgs_subtitle";
        case "dvdsub": case "vobsub": return "dvd_subtitle";
        case "dvbsub": return "dvb_subtitle";
        case "ssa": return "ass";
        default: return format;
    }
}

/** An untitled track can arrive as SUBRIP, Track 2 (srt), UND (srt) or External 1. */
function unnamed(track: SubtitleSignature): boolean {
    const title = normalized(track.label);
    if (!title || (track.source === "external" && /^external \d+$/.test(title))) return true;
    const format = /^(?:track \d+|und) \((.+)\)$/.exec(title)?.[1] ?? title;
    return savedFormat(format) === savedFormat(track.codec);
}

/** Details and playback score the same saved choice in the plan's combined order. */
export function preferredCatalogSubtitle<Track extends SubtitleSignature>(tracks: readonly Track[], signature: SubtitleSignature | undefined): Track | undefined {
    if (signature === undefined) return undefined;
    const wanted = language(signature.language).split("-")[0];
    const label = normalized(signature.label);
    const codec = savedFormat(signature.codec);
    const candidates = combinedOrder(tracks).filter(track => deliverable(track) && sameRole(track, signature));
    if (!wanted && unnamed(signature)) {
        if (!codec) return undefined;
        const source = signature.source === "unknown" ? "embedded" : signature.source;
        const matches = candidates.filter(track => !language(track.language) && track.source === source && savedFormat(track.codec) === codec
            && track.forced === signature.forced && track.hearingImpaired === signature.hearingImpaired);
        return matches.find(track => normalized(track.label) === label) ?? matches.find(unnamed) ?? (label ? undefined : matches[0]);
    }
    // The score compares base languages, so only an exact match tells en-US from en-GB.
    const exact = candidates.filter(track => matchesSubtitle(track, signature));
    if (exact.length === 1) return exact[0];
    let best: Track | undefined;
    let bestScore = 0;
    for (const track of candidates) {
        const actual = language(track.language).split("-")[0];
        if (actual && actual !== wanted) continue;
        const labelHit = label && normalized(track.label).includes(label);
        if (!actual && !labelHit) continue;
        const score = (actual ? 5 : 0) + (labelHit ? 2 : 0) + (signature.forced === track.forced ? 1 : 0)
            + (signature.hearingImpaired === track.hearingImpaired ? 1 : 0) + (codec && codec === savedFormat(track.codec) ? 1 : 0);
        const sourceWins = signature.source !== "unknown" && track.source === signature.source && best?.source !== signature.source;
        if (score > bestScore || (score === bestScore && sourceWins)) { best = track; bestScore = score; }
    }
    return best;
}

const primary = (value: string | undefined) => language(value).split("-")[0];

function usableFallback(preferences: SubtitlePreferences): string | undefined {
    if (!preferences.fallbackLanguage) return undefined;
    const wanted = primary(preferences.language);
    const fallback = language(preferences.fallbackLanguage);
    if (!wanted || wanted === "original" || !fallback || fallback === "original" || primary(fallback) === wanted) return undefined;
    return fallback;
}

/** PlaybackPrefsResolver.swift:384-427. A source can change, but two named regions must agree. */
function sameForcedTrack(track: SubtitleSignature, signature: SubtitleSignature): boolean {
    const actual = language(track.language);
    const saved = language(signature.language);
    if (actual !== saved && (primary(actual) !== primary(saved) || (actual.includes("-") && saved.includes("-")))) return false;
    return deliverable(track) && track.forced && sameRole(track, signature)
        && track.hearingImpaired === signature.hearingImpaired && savedFormat(track.codec) === savedFormat(signature.codec)
        && (!signature.label || normalized(track.label) === normalized(signature.label) || (unnamed(track) && unnamed(signature)));
}

/** PlaybackPrefsResolver.swift:616-632. Full fallback dialogue plays only when no preferred dialogue can. */
function fullFallbackPlays(tracks: readonly SubtitleSignature[], preferences: SubtitlePreferences): boolean {
    const fallback = primary(usableFallback(preferences));
    if (!fallback) return false;
    const wanted = primary(preferences.language);
    const audio = primary(preferences.audioLanguage);
    if (preferences.mode === "auto" && (audio === wanted || audio === fallback)) return false;
    const dialogue = tracks.filter(track => deliverable(track) && !track.forced).map(track => primary(track.language));
    return !dialogue.includes(wanted) && dialogue.includes(fallback);
}

/** PlaybackPrefsResolver.swift:171-181 at 9cf66a72. Only the saved forced track itself stays ahead of fallback dialogue. */
export function savedSubtitle<Track extends SubtitleSignature>(tracks: readonly Track[], preferences: SubtitlePreferences): Track | undefined {
    const signature = preferences.signature;
    if (!signature) return undefined;
    const match = preferredCatalogSubtitle(tracks, signature);
    if (!match?.forced || !fullFallbackPlays(tracks, preferences)) return match;
    if (!signature.forced) return undefined;
    return sameForcedTrack(match, signature) ? match : tracks.find(track => sameForcedTrack(track, signature));
}

/** DetailPlaybackFormatting.swift:309-314. Details keeps a forced pick in the fallback's own language, even one that only resembles it. */
export function detailsSubtitle<Track extends SubtitleSignature>(tracks: readonly Track[], preferences: SubtitlePreferences): Track | undefined {
    const fallback = primary(usableFallback(preferences));
    return fallback && preferences.signature && primary(preferences.signature.language) === fallback
        ? preferredCatalogSubtitle(tracks, preferences.signature) : savedSubtitle(tracks, preferences);
}

/** PlaybackPrefsResolver.swift:634-666. Downloads are unknown to Details, so try known sources first for SDH. */
function fallbackSubtitle(inventory: readonly SubtitleTrack[], fallback: string, signature: SubtitleSignature | undefined): SubtitleTrack | undefined {
    const wanted = primary(fallback);
    let candidates = inventory.filter(track => primary(track.language) === wanted);
    const prefer = (predicate: (track: SubtitleTrack) => boolean): void => {
        const matches = candidates.filter(predicate);
        if (matches.length) candidates = matches;
    };
    const accessible = (track: SubtitleSignature) => track.hearingImpaired || titleIndicatesHearingImpaired(track.label);
    const sdh = signature !== undefined && accessible(signature);
    prefer(track => !titleIndicatesCommentary(track.label));
    prefer(track => track.delivery !== "burn_in_only" && !isBitmapFormat(track.codec));
    prefer(track => !track.forced);
    if (sdh) {
        const source = signature.source === "unknown" ? "embedded" : signature.source;
        prefer(track => track.source !== "downloaded");
        prefer(track => track.source === source);
    }
    prefer(track => accessible(track) === sdh);
    return preferred(candidates, fallback);
}

function preferred(tracks: readonly SubtitleTrack[], wanted: string | undefined, signature?: SubtitleSignature): SubtitleTrack | undefined {
    const tag = language(wanted);
    if (!tag) return undefined;
    const rank = (track: SubtitleTrack): number => {
        const candidate = language(track.language);
        if (!candidate || candidate.split("-")[0] !== tag.split("-")[0]) return Infinity;
        const languageRank = candidate === tag ? 0 : candidate.includes("-") ? 2 : 1;
        const priority = (track.delivery === "burn_in_only" ? 32 : 0) + (track.forced ? 16 : 0) + (track.hearingImpaired ? 8 : 0) + (track.source === "embedded" ? 0 : track.source === "external" ? 1 : 2);
        // Outranks every other trait. Across roles the saved choice says nothing, so its likeness does not count.
        const role = sameRole(track, signature) ? 0 : 100000;
        const likeness = signature === undefined || role > 0 ? 0 : (track.source === signature.source ? 4 : 0) + (track.forced === signature.forced ? 2 : 0) + (track.hearingImpaired === signature.hearingImpaired ? 2 : 0) + (normalized(track.codec) === normalized(signature.codec) ? 1 : 0) + (normalized(track.label) === normalized(signature.label) ? 1 : 0);
        return role + languageRank * 10000 - likeness * 100 + priority;
    };
    return tracks.filter(track => Number.isFinite(rank(track))).slice().sort((left, right) => rank(left) - rank(right))[0];
}

/**
 * Names a subtitle before start, the way Apple does once the version's rows are known.
 * The catalog lists every embedded row, then every external row, and omits downloaded rows.
 * The plan lists external, then embedded, then downloaded. Downloaded rows are a suffix, so
 * they do not move the earlier ordinals; a downloaded row has no stable catalog ordinal.
 * The plan inventory remains authoritative when this guess is not echoed.
 */
export function startSubtitleTrackId(fileId: string, intent: SubtitleIntent | undefined, tracks: readonly CatalogSubtitleTrack[] | undefined, preferences?: SubtitlePreferences): string | undefined {
    if (intent === undefined || intent.kind === "off" || tracks === undefined || tracks.length === 0) return undefined;
    // Catalog preferences decode with no audio id, so audioLanguage arrives blank.
    // Auto would then pick a full subtitle the matching audio does not need.
    if (intent.kind === "auto" && (preferences === undefined || (language(preferences.language) && !preferences.audioLanguage?.trim()))) return undefined;
    // A saved downloaded choice has no catalog row; naming a catalog row would only force a track change.
    if (intent.kind !== "track" && preferences?.mode !== "off" && preferences?.signature?.source === "downloaded") return undefined;
    try {
        const pick = catalogSubtitle(fileId, intent, tracks, preferences);
        return pick?.track.source === "downloaded" ? undefined : pick?.trackId;
    } catch {
        return undefined;
    }
}

/** Use the same row for the Details label and the provisional start id. */
export function catalogSubtitle(fileId: string, intent: SubtitleIntent, tracks: readonly CatalogSubtitleTrack[], preferences?: SubtitlePreferences) {
    const ordered = combinedOrder(tracks);
    const inventory = provisionalInventory(fileId, ordered);
    const untouched = defaultSubtitle(tracks);
    const trackId = initialSubtitle(intent, inventory, preferences, untouched === undefined ? undefined : inventory[ordered.indexOf(untouched)]?.trackId);
    if (trackId === undefined) return undefined;
    const track = ordered[inventory.findIndex(row => row.trackId === trackId)];
    return track === undefined ? undefined : { track, trackId };
}

/** The combined ordinal order: externals, then embedded, then downloaded. Catalog array order is kept inside each source. */
function combinedOrder<Track extends SubtitleSignature>(tracks: readonly Track[]): readonly Track[] {
    return [
        ...tracks.filter(track => track.source === "external"),
        ...tracks.filter(track => track.source !== "external" && track.source !== "downloaded"),
        ...tracks.filter(track => track.source === "downloaded"),
    ];
}

/**
 * What Apple's start request freezes when the file lacks the requested language (`.noChange`):
 * the file's default track, else a forced one, skipping a row the server cannot deliver.
 */
export function defaultSubtitle(tracks: readonly CatalogSubtitleTrack[]): CatalogSubtitleTrack | undefined {
    const routable = combinedOrder(tracks).filter(track => track.source === "external" || Boolean(track.codec?.trim()));
    return routable.find(track => track.isDefault === true) ?? routable.find(track => track.forced);
}

/** Combined ordinals before a plan exists, over `combinedOrder`. */
function provisionalInventory(fileId: string, ordered: readonly CatalogSubtitleTrack[]): readonly SubtitleTrack[] {
    return ordered.map((track, index): SubtitleTrack => ({
        trackId: `file:${fileId}:subtitle:${index}`,
        combinedIndex: index,
        source: track.source,
        delivery: "unknown",
        label: track.label,
        language: track.language,
        codec: track.codec,
        forced: track.forced,
        hearingImpaired: track.hearingImpaired,
        url: undefined,
        streamIndex: undefined,
        containerTrackId: undefined,
        nativeSelectable: undefined,
        hlsRendition: undefined,
    }));
}

/** Apple's `hasUnsupportedFormat` and the plan's `unplayable` flag: the server refuses or cannot deliver these rows. */
const deliverable = (track: Pick<SubtitleTrack, "source" | "codec" | "unplayable">): boolean => track.unplayable !== true && !(track.source === "embedded" && !track.codec?.trim());

/**
 * Apple's Details selector never seeds a saved choice the server cannot deliver, so the player resolves Auto instead.
 * A pick made on Details stays explicit and starts without subtitles.
 */
export function playableIntent(intent: SubtitleIntent, tracks: readonly SubtitleTrack[], preferences?: SubtitlePreferences): SubtitleIntent {
    if (intent.kind !== "track" || intent.saved !== true) return intent;
    if (preferences && usableFallback(preferences)) {
        const saved = detailsSubtitle(tracks, preferences);
        return saved ? { ...intent, signature: saved } : { kind: "auto" };
    }
    const { forced, hearingImpaired } = intent.signature;
    const match = preferredCatalogSubtitle(tracks.filter(track => track.forced === forced && track.hearingImpaired === hearingImpaired), intent.signature);
    return match ? intent : { kind: "auto" };
}

/** Only a requested language missing from the file can fall back to `current`: the file default or the plan's selection. */
export function initialSubtitle(intent: SubtitleIntent, tracks: readonly SubtitleTrack[], preferences?: SubtitlePreferences, current?: string): string | undefined {
    if (intent.kind === "off") return undefined;
    if (intent.kind === "track") {
        if (intent.saved) return preferredCatalogSubtitle(tracks, intent.signature)?.trackId;
        const matches = tracks.filter(track => matchesSubtitle(track, intent.signature));
        if (matches.length !== 1) throw new Error("Selected subtitles are no longer uniquely available.");
        // Apple plays on without subtitles when the chosen row cannot be delivered.
        return matches[0] !== undefined && deliverable(matches[0]) ? matches[0].trackId : undefined;
    }
    const inventory = tracks.filter(deliverable);
    if (preferences === undefined) throw new Error("Subtitle preferences are unavailable.");
    const forced = (): string | undefined => preferences.showForced ? preferred(inventory.filter(track => track.forced), preferences.audioLanguage)?.trackId : undefined;
    if (preferences.mode === "off") return forced();
    const wanted = language(preferences.language);
    const signature = preferences.signature;
    if (!wanted) return preferredCatalogSubtitle(inventory, signature)?.trackId ?? forced();
    const fallback = usableFallback(preferences);
    if (!fallback && preferences.mode === "always" && signature !== undefined) {
        const exact = inventory.filter(track => sameRole(track, signature) && matchesSubtitle(track, signature));
        if (exact.length === 1) return exact[0]?.trackId;
    }
    const saved = fallback ? savedSubtitle(inventory, preferences) : undefined;
    if (saved) return saved.trackId;
    const audio = language(preferences.audioLanguage);
    if (preferences.mode === "auto" && audio && audio.split("-")[0] === wanted.split("-")[0]) return forced();
    if (fallback) {
        const dialogue = inventory.filter(track => !track.forced);
        const full = preferred(dialogue, wanted, signature);
        if (full) return full.trackId;
        const signs = preferred(inventory, wanted, signature);
        if (preferences.mode === "auto" && primary(audio) === primary(fallback)) return signs?.trackId ?? forced();
        const second = fallbackSubtitle(signs ? dialogue : inventory, fallback, signature);
        if (second || signs) return second?.trackId ?? signs?.trackId;
    } else {
        const pick = preferred(inventory, wanted, signature);
        if (pick) return pick.trackId;
    }
    return (preferences.showForced ? inventory.find(track => track.forced)?.trackId : undefined) ?? current;
}
