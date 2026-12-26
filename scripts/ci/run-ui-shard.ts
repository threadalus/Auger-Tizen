import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { basename } from "node:path";
import { nodeTestArgs } from "../run-ui-tests.ts";

// Rounded test seconds from Tizen Builds run 51950288044, adjusted for shards 3 and 13 in 51952150620.
// These weights affect placement only. Every discovered file runs, including new ones.
const seconds = new Map(Object.entries({
    browse: 246, detailsLayout: 193, app: 184, requests: 124, preplay: 93, profiles: 91,
    personal: 82, home: 80, player: 72, settings: 68, watchPartyLobby: 62, watchPartyPlayback: 62,
    audiobookPlayer: 61, libraryPages: 60, cardActions: 51, personFilmography: 48, signIn: 48, rtl: 45,
    detailsRails: 38, calendar: 36, topBar: 36, audiobooks: 34, skipSaveErrors: 34, detailsPopovers: 33,
    accountsParity: 30, homeRealtime: 29, watchParty: 29, homeCardMenu: 27, profileLaunch: 26,
    accountsLanguage: 24, legacyBundle: 24, focusParity: 23, watchPartyLanguage: 23, detailsNotInterested: 22,
    personHero: 22, textScale: 21, notifications: 20, detailsRating: 20,
}));
const groups = new Map([["browse", 4], ["app", 3], ["detailsLayout", 2], ["requests", 2]]);

export function uiShard(spec: string, files = readdirSync("test/ui").filter(file => file.endsWith(".test.ts"))) {
    const [number = 0, total = 0] = spec.split("/").map(Number);
    if (!Number.isInteger(number) || !Number.isInteger(total) || spec !== `${number}/${total}`
        || number < 1 || number > total || total < Math.max(...groups.values()) || total > files.length) {
        throw new Error(`Invalid UI shard: ${spec}`);
    }
    const tasks = [...files].sort().flatMap(file => {
        const suite = basename(file, ".test.ts");
        const count = groups.get(suite) ?? 1;
        const weight = (seconds.get(suite) ?? 8) / count + 1; // Allow a second per file for startup.
        return Array.from({ length: count }, (_, index) => ({ file, index, count, weight }));
    });

    // Schedule longest first across two workers per runner. Node loads a file only once per runner.
    const shards = Array.from({ length: total }, () => new Map<string, { index: number; count: number }>());
    const workers = shards.flatMap(shard => [{ shard, load: 0 }, { shard, load: 0 }]);
    for (const { file, index, count, weight } of tasks.sort((a, b) => b.weight - a.weight)) {
        const worker = workers.filter(w => !w.shard.has(file)).reduce((a, b) => a.load <= b.load ? a : b);
        worker.shard.set(file, { index, count });
        worker.load += weight;
    }
    return shards[number - 1]!;
}

if (import.meta.main) {
    const shard = process.argv[2] ?? "";
    const files = [...uiShard(shard).keys()].map(file => `test/ui/${file}`);
    if (!files.length) throw new Error(`No files for UI shard ${shard}`);
    console.log(`UI shard ${shard}: ${files.join(" ")}`);
    const result = spawnSync(process.execPath, nodeTestArgs(files), {
        env: { ...process.env, AUGER_UI_SHARD: shard },
        stdio: "inherit",
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
}
