import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

test("the shard command runs only its assigned files with the shard set and reports child failures", t => {
    const cwd = mkdtempSync(join(tmpdir(), "auger-shard-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const dir = join(cwd, "test/ui");
    mkdirSync(dir, { recursive: true });
    const specs = Array.from({ length: 8 }, (_, i) => `spec${i}.test.ts`);
    for (const file of specs) {
        writeFileSync(join(dir, file), `
            import assert from "node:assert/strict";
            import { writeFileSync } from "node:fs";
            assert.equal(process.env.AUGER_UI_SHARD, "2/4");
            writeFileSync("${file}", "");
        `);
    }
    const run = () => spawnSync(process.execPath, [resolve("scripts/ci/run-ui-shard.ts"), "2/4"], {
        cwd, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    const result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const expected = [...uiShard("2/4", specs).keys()].sort();
    assert.deepEqual(readdirSync(cwd).filter(file => file.endsWith(".test.ts")).sort(), expected);

    writeFileSync(join(dir, expected[0]!), 'throw new Error("intentional shard failure");');
    const failed = run();
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout + failed.stderr, /intentional shard failure/);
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
