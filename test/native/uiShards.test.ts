import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { uiShard } from "../../scripts/ci/run-ui-shard.ts";

const files = readdirSync("test/ui").filter(file => file.endsWith(".test.ts"));
const groups = new Map([["browse.test.ts", 4], ["app.test.ts", 3], ["detailsLayout.test.ts", 2], ["requests.test.ts", 2]]);
const shards = Array.from({ length: 16 }, (_, i) => `${i + 1}/16`);

test("CI schedules every spec, including new files, with no duplicate file in a runner", () => {
    const specs = [...files, "new.test.ts", "constructor.test.ts"];
    const plans = shards.map(shard => [...uiShard(shard, specs).keys()]);
    assert.ok(plans.every(plan => plan.length > 0 && new Set(plan).size === plan.length));
    assert.deepEqual(plans.flat().sort(), specs.flatMap(file => Array(groups.get(file) ?? 1).fill(file)).sort());
    assert.deepEqual(shards.map(shard => [...uiShard(shard, [...specs].reverse()).keys()]), plans);
});

test("bad shard coordinates cannot silently run a subset or fall back to local tests", () => {
    for (const spec of ["", "1", "0/16", "1.5/16", "17/16", "1/16/2", "1/0"]) {
        assert.throws(() => uiShard(spec), Error, spec);
    }
});

test("the combined CI registrations equal the local tests, including direct and generated cases", async () => {
    // Collect registrations from the real modules without running browser hooks or test bodies.
    const stub = "data:text/javascript," + encodeURIComponent(`
        export const names = [], before = () => {}, after = () => {}, test = name => names.push(name);
    `);
    const { names } = await import(stub) as { names: string[] };
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            return specifier === "node:test" ? { url: stub, shortCircuit: true } : next(specifier, context);
        },
    });
    const original = process.env.AUGER_UI_SHARD;
    try {
        for (const [file, count] of groups) {
            delete process.env.AUGER_UI_SHARD;
            await import(`../ui/${file}?local`);
            const local = names.splice(0);
            assert.ok(local.length >= count, file);
            const combined: string[] = [];
            for (const shard of shards) {
                const part = uiShard(shard).get(file);
                if (!part) continue;
                process.env.AUGER_UI_SHARD = shard;
                await import(`../ui/${file}?shard=${shard}`);
                const selected = names.splice(0);
                assert.deepEqual(selected, local.filter((_, i) => i % count === part.index), `${file} ${shard}`);
                combined.push(...selected);
            }
            assert.deepEqual(combined.sort(), local.sort(), file);
        }
    } finally {
        hooks.deregister();
        if (original === undefined) delete process.env.AUGER_UI_SHARD;
        else process.env.AUGER_UI_SHARD = original;
    }
});
