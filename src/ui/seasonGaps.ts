import type { Season, UnavailableSeason } from "../contracts/v2/catalog.ts";
import { orderedEpisodeSeasons } from "./episodeRail.ts";

type UnavailableSeasonRun = {
    readonly seasons: readonly UnavailableSeason[];
    readonly id: string;
    readonly endId: string;
};

export type SeasonPickerEntry =
    | { readonly kind: "library"; readonly season: Season; readonly id: string }
    | { readonly kind: "unavailable"; readonly season: UnavailableSeason; readonly id: string }
    | { readonly kind: "run"; readonly run: UnavailableSeasonRun; readonly id: string }
    | { readonly kind: "fold"; readonly run: UnavailableSeasonRun; readonly id: string };

/** Library keys also address season links from outside the picker. */
export function pickerKey(entry: SeasonPickerEntry): string {
    return `season:${entry.kind === "library" ? entry.season.seasonNumber : entry.id}`;
}

/** SeasonGaps.swift at bfa6f760. A library or upcoming season breaks a run, a numbering gap does not. */
export function seasonPickerEntries(library: readonly Season[], unavailable: readonly UnavailableSeason[], unfolded: ReadonlySet<string> = new Set()): SeasonPickerEntry[] {
    if (!library.length) return [];
    const ordered = orderedEpisodeSeasons(library).map(number => library.find(season => season.seasonNumber === number)!);
    const seasons = new Map<number, Season | UnavailableSeason>(ordered.map(season => [season.seasonNumber, season]));
    for (const season of unavailable) {
        if (season.seasonNumber > 0 && season.state !== "unknown" && !seasons.has(season.seasonNumber)) seasons.set(season.seasonNumber, season);
    }
    // Keep the original library-only rail. Apple's combined picker leads with Specials.
    const sorted = [...seasons.values()];
    if (sorted.length > ordered.length) {
        const special = (season: Season | UnavailableSeason) => season.seasonNumber === 0 || ("isSpecials" in season && season.isSpecials);
        sorted.sort((a, b) => Number(!!special(b)) - Number(!!special(a)) || a.seasonNumber - b.seasonNumber);
    }

    const entries: SeasonPickerEntry[] = [];
    let missing: UnavailableSeason[] = [];
    const flush = (): void => {
        const first = missing[0];
        if (!first) return;
        if (missing.length === 1) entries.push({ kind: "unavailable", season: first, id: first.id });
        else {
            const run = { seasons: missing, id: `season-run:${first.id}`, endId: `season-run-end:${first.id}` };
            if (unfolded.has(run.id)) {
                entries.push({ kind: "fold", run, id: run.id });
                for (const season of missing) entries.push({ kind: "unavailable", season, id: season.id });
                entries.push({ kind: "fold", run, id: run.endId });
            } else entries.push({ kind: "run", run, id: run.id });
        }
        missing = [];
    };
    for (const season of sorted) {
        if (!("state" in season)) {
            flush();
            entries.push({ kind: "library", season, id: season.id });
        } else if (season.state === "missing") missing.push(season);
        else {
            flush();
            entries.push({ kind: "unavailable", season, id: season.id });
        }
    }
    flush();
    return entries;
}
