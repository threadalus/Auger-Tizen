import { audioPreferenceOperations, type AudioPreferencePick } from "../api/audioPreferenceOperations.ts";
import { subtitlePreferenceOperations } from "../api/subtitlePreferenceOperations.ts";
import type { PlaybackPlan } from "../contracts/v2/playback.ts";
import type { NativeSession } from "../session/session.ts";
import { trackPreferenceQueue } from "../session/trackPreferenceQueue.ts";
import type { Attempt } from "./attempt.ts";
import { matchesSubtitle } from "./preplaySubtitles.ts";
import { selectedSubtitle } from "./subtitleTransportRules.ts";

export interface EpisodeTrackPick {
    readonly plan: PlaybackPlan;
    readonly kind: "audio" | "subtitle";
    readonly subtitleId?: string;
}

export function sameEpisodeTrack({ plan, kind, subtitleId }: EpisodeTrackPick, replacement: PlaybackPlan): boolean {
    if (plan.effectiveMediaFileId !== replacement.effectiveMediaFileId) return false;
    if (kind === "audio") return plan.selectedTracks.audio?.id === replacement.selectedTracks.audio?.id;
    return replacement.subtitle.mode !== "unknown" && (subtitleId ?? selectedSubtitle(plan)) === selectedSubtitle(replacement);
}

export function selectedAudio(attempt: Attempt, plan: PlaybackPlan): AudioPreferencePick | undefined {
    const fileId = plan.effectiveMediaFileId;
    const version = attempt.tracks?.state === "ready" ? attempt.tracks.versions.find(candidate => candidate.fileId === fileId) : undefined;
    const ordinal = version?.audio.findIndex((_, index) => `file:${fileId}:audio:${index}` === plan.selectedTracks.audio?.id) ?? -1;
    const track = version?.audio[ordinal];
    return track === undefined ? undefined : { track, ordinal };
}

function preference(attempt: Attempt, seriesId: string, { plan, kind, subtitleId }: EpisodeTrackPick) {
    if (kind === "audio") {
        const audio = selectedAudio(attempt, plan);
        return audio && audioPreferenceOperations.write(seriesId, audio);
    }
    if (plan.subtitle.mode === "off" && subtitleId === undefined) return subtitlePreferenceOperations.write(seriesId, "off");
    if (plan.subtitle.mode === "unknown") return;
    const id = subtitleId ?? selectedSubtitle(plan);
    const row = plan.subtitle.inventory.find(entry => entry.trackId === id);
    if (row?.source === "external") {
        // Silo lists external rows first, in catalog order. Only the catalog names their selection indexes.
        const episode = attempt.subtitles.episode ?? attempt.request.subtitlePreferences?.episode;
        const track = episode?.fileId === plan.effectiveMediaFileId ? episode.external[row.combinedIndex] : undefined;
        if (track?.selectionIndex === undefined || !matchesSubtitle(row, track)) return;
        return subtitlePreferenceOperations.write(seriesId, { track });
    }
    // The combined ordinal is only for this plan. Details persists the file's stream index.
    if (row?.source !== "embedded" || row.streamIndex === undefined) return;
    return subtitlePreferenceOperations.write(seriesId, { track: { ...row, selectionIndex: row.streamIndex, externalPath: "" } });
}

export function episodeSeriesId(attempt: Attempt): string | undefined {
    const { request } = attempt;
    if (!request.episode || request.tvReceivedAt !== undefined || request.watchParty || request.shuffleId !== undefined) return;
    const detail = attempt.hud.metadata;
    return attempt.subtitles.episode?.seriesId ?? request.seriesId ?? request.subtitlePreferences?.episode?.seriesId
        ?? (detail?.id === request.contentId && detail.type === "episode" ? detail.seriesId : undefined);
}

export function saveEpisodeTrack(session: NativeSession, attempt: Attempt, pick: EpisodeTrackPick): void {
    const authority = attempt.signal;
    const seriesId = episodeSeriesId(attempt);
    if (!seriesId || authority.aborted) return;
    const spec = preference(attempt, seriesId, pick);
    if (!spec) return;
    void trackPreferenceQueue(session, spec.path).enqueue(async () => {
        if (!authority.aborted) await session.call({ ...spec, profileScoped: true, signal: authority });
    }).catch(() => undefined);
}

export function waitForEpisodeTrackSaves(session: NativeSession, seriesId: string): Promise<void[]> {
    return Promise.all([audioPreferenceOperations, subtitlePreferenceOperations].map(operations =>
        trackPreferenceQueue(session, operations.read(seriesId).path).writing));
}
