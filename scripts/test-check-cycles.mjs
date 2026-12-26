import assert from "node:assert/strict";
import test from "node:test";
import { checkCycles, findCycleEdges } from "./check-cycles.mjs";

function metafileOf(edges) {
    const inputs = {};
    for (const [file, targets] of Object.entries(edges)) {
        inputs[file] = { imports: targets.map((path) => ({ path })) };
    }
    return { inputs };
}

test("acyclic src graph passes", () => {
    const metafile = metafileOf({
        "src/main.ts": ["src/a.ts"],
        "src/a.ts": ["src/b.ts"],
        "src/b.ts": [],
    });
    assert.deepEqual(findCycleEdges(metafile), []);
    assert.doesNotThrow(() => checkCycles(metafile));
});

test("injected multi-file cycle fails and names its edges", () => {
    const metafile = metafileOf({
        "src/ui/episodeLabel.ts": ["src/ui/episodeCaption.ts"],
        "src/ui/episodeCaption.ts": ["src/ui/cardPresentation.ts"],
        "src/ui/cardPresentation.ts": ["src/ui/episodeLabel.ts"],
    });
    assert.deepEqual(findCycleEdges(metafile), [
        "src/ui/cardPresentation.ts -> src/ui/episodeLabel.ts",
        "src/ui/episodeCaption.ts -> src/ui/cardPresentation.ts",
        "src/ui/episodeLabel.ts -> src/ui/episodeCaption.ts",
    ]);
    assert.throws(
        () => checkCycles(metafile),
        /Runtime import cycle edge\(s\) in src\/[\s\S]*src\/ui\/episodeLabel\.ts -> src\/ui\/episodeCaption\.ts/,
    );
});

test("injected edge inside a cycle fails", () => {
    const metafile = metafileOf({
        "src/a.ts": ["src/b.ts", "src/c.ts"],
        "src/b.ts": ["src/a.ts", "src/c.ts"],
        "src/c.ts": ["src/a.ts"],
    });
    assert.throws(
        () => checkCycles(metafile),
        /Runtime import cycle edge\(s\) in src\/[\s\S]*src\/b\.ts -> src\/c\.ts/,
    );
});

test("detects a direct self-loop", () => {
    const metafile = metafileOf({
        "src/self.ts": ["src/self.ts"],
    });
    assert.deepEqual(findCycleEdges(metafile), ["src/self.ts -> src/self.ts"]);
    assert.throws(() => checkCycles(metafile), /src\/self\.ts -> src\/self\.ts/);
});

test("fails closed when esbuild metafile inputs are missing", () => {
    assert.throws(() => checkCycles(undefined), /Missing esbuild metafile inputs/);
    assert.throws(() => checkCycles({}), /Missing esbuild metafile inputs/);
});

test("ignores non-src inputs such as node_modules", () => {
    const metafile = metafileOf({
        "node_modules/pkg/a.js": ["node_modules/pkg/b.js"],
        "node_modules/pkg/b.js": ["node_modules/pkg/a.js"],
        "src/main.ts": ["node_modules/pkg/a.js"],
    });
    assert.deepEqual(findCycleEdges(metafile), []);
    assert.doesNotThrow(() => checkCycles(metafile));
});
