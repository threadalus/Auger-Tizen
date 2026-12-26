import { basename } from "node:path";
import { test } from "node:test";
import { uiShard } from "../../../scripts/ci/run-ui-shard.ts";

export function partitionTests(file: string) {
    const shard = process.env.AUGER_UI_SHARD;
    if (shard === undefined) return test;
    const part = uiShard(shard).get(basename(file));
    if (!part) throw new Error(`${file} does not belong to UI shard ${shard}`);
    let ordinal = 0;
    return (name: string, body: () => Promise<void>) => {
        if (ordinal++ % part.count === part.index) return test(name, body);
    };
}
