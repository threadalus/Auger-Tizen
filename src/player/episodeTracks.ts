import { audioPreferenceOperations, type AudioPreferencePick } from "../api/audioPreferenceOperations.ts";
import { subtitlePreferenceOperations } from "../api/subtitlePreferenceOperations.ts";
import type { PlaybackPlan } from "../contracts/v2/playback.ts";
import type { NativeSession } from "../session/session.ts";
import { trackPreferenceDelivery } from "../session/trackPreferenceDelivery.ts";
import type { Attempt } from "./attempt.ts";
import { matchesSubtitle } from "./preplaySubtitles.ts";
import { selectedSubtitle } from "./subtitleTransportRules.ts";

export interface EpisodeTrackPick {
    readonly plan: PlaybackPlan;
    readonly kind: "audio" | "subtitle";
}

export function selectedAudio(attempt: Attempt, plan: PlaybackPlan): AudioPreferencePick | undefined {
    const fileId = plan.effectiveMediaFileId;
    const version = attempt.tracks?.state === "ready" ? attempt.tracks.versions.find(candidate => candidate.fileId === fileId) : undefined;
    const ordinal = version?.audio.findIndex((_, index) => `file:${fileId}:audio:${index}` === plan.selectedTracks.audio?.id) ?? -1;
    const track = version?.audio[ordinal];
    return track === undefined ? undefined : { track, ordinal };
}

function preference(attempt: Attempt, seriesId: string, { plan, kind }: EpisodeTrackPick) {
    if (kind === "audio") {
        const audio = selectedAudio(attempt, plan);
        return audio && audioPreferenceOperations.write(seriesId, audio);
    }
    if (plan.subtitle.mode === "off") return subtitlePreferenceOperations.write(seriesId, "off");
    if (plan.subtitle.mode === "unknown") return;
    const id = selectedSubtitle(plan);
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

export function saveEpisodeTrack(session: NativeSession, attempt: Attempt, pick: EpisodeTrackPick): void {
    const { request, signal } = attempt;
    if (!request.episode || request.tvReceivedAt !== undefined || request.watchParty || request.shuffleId !== undefined || signal.aborted) return;
    const detail = attempt.hud.metadata;
    const seriesId = attempt.subtitles.episode?.seriesId ?? request.seriesId ?? request.subtitlePreferences?.episode?.seriesId
        ?? (detail?.id === request.contentId && detail.type === "episode" ? detail.seriesId : undefined);
    if (!seriesId) return;
    const spec = preference(attempt, seriesId, pick);
    if (!spec) return;
    // Back keeps a confirmed pick. A Profile change cancels both sent and queued writes.
    void trackPreferenceDelivery(session, spec.path).enqueue(async () => {
        if (!signal.aborted) await session.call({ ...spec, profileScoped: true, signal });
    }).catch(() => undefined);
}

/** Up Next discovers a file before the viewer can pick tracks. Start and the file's watch read resolve them afresh. */
export function pendingEpisodeTracks(session: NativeSession, seriesId: string): Promise<void[]> {
    return Promise.all([audioPreferenceOperations, subtitlePreferenceOperations].map(operations =>
        trackPreferenceDelivery(session, operations.read(seriesId).path).writing));
}
