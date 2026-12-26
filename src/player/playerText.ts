import { translate } from "../i18n/translate.ts";
import { airDateLabel } from "../ui/episodeLabel.ts";

/**
 * `PreparedPlayback.episodeTag` (PlaybackSessionBridge.swift:47-60): `catalog.episodeCaption`
 * when both numbers are present, falling back to `calendar.seasonShort` / `calendar.episodeShort`.
 * Season and episode codes keep ASCII digits in every language (`LocaleFormat.codeNumber`).
 * An episode of a date-labeled series reads its air date instead (silo-apple 5495cdfc).
 */
export function episodeTag(seasonNumber: number | undefined, episodeNumber: number | undefined, labels?: string, airDate?: string): string | undefined {
    if (seasonNumber !== undefined && episodeNumber !== undefined) {
        return airDateLabel(labels, airDate) ?? translate("catalog.episodeCaption", { season: String(seasonNumber), episode: String(episodeNumber) });
    }
    if (seasonNumber !== undefined) return translate("calendar.seasonShort", { season: String(seasonNumber) });
    if (episodeNumber !== undefined) return translate("calendar.episodeShort", { episode: String(episodeNumber) });
    return undefined;
}

/** Compact runtime for the Info pane. PlayerTimeFormatter.formatRuntime. */
export function runtimeText(seconds: number | undefined): string | undefined {
    if (seconds === undefined || !(seconds > 0)) return undefined;
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    return `${minutes}m`;
}

/** PlayerNextUpScreen.finishedHeadline (silo-apple 199deab1): "You've finished Andor" after a finale or a movie, else the screen's own line. */
export function clockText(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const two = (value: number): string => (value < 10 ? `0${value}` : String(value));
    return hours > 0 ? `${hours}:${two(minutes)}:${two(secs)}` : `${minutes}:${two(secs)}`;
}
