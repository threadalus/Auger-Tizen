// Fail the build when any runtime import cycle enters src/.
import { isAbsolute, relative, resolve, sep } from "node:path";

const asciiOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function normalizeSrcPath(file, options) {
    if (typeof file !== "string") return undefined;
    if (options?.srcDir && options?.rootDir) {
        const abs = resolve(options.rootDir, file);
        const rel = relative(options.srcDir, abs);
        if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
        return `src/${rel.split(sep).join("/")}`;
    }
    return file.startsWith("src/") ? file : undefined;
}

/**
 * Return every directed `from -> to` runtime import edge in `src/` that participates in
 * a strongly connected component (size > 1, or a self-loop), sorted deterministically.
 */
export function findCycleEdges(metafile, options) {
    if (!metafile || typeof metafile !== "object" || !metafile.inputs || typeof metafile.inputs !== "object") {
        throw new Error("Missing esbuild metafile inputs; enable metafile: true to check import cycles.");
    }
    const inputs = metafile.inputs;
    const adj = new Map();
    for (const [file, info] of Object.entries(inputs)) {
        const from = normalizeSrcPath(file, options);
        if (from === undefined) continue;
        const targets = [
            ...new Set(
                (info.imports ?? [])
                    .map((entry) => normalizeSrcPath(entry.path, options))
                    .filter((target) => target !== undefined),
            ),
        ].sort(asciiOrder);
        adj.set(from, targets);
    }

    let nextIndex = 0;
    const index = new Map();
    const lowlink = new Map();
    const onStack = new Set();
    const stack = [];
    const sccs = [];

    function visit(node) {
        index.set(node, nextIndex);
        lowlink.set(node, nextIndex);
        nextIndex += 1;
        stack.push(node);
        onStack.add(node);

        for (const next of adj.get(node) ?? []) {
            if (!adj.has(next)) continue;
            if (!index.has(next)) {
                visit(next);
                lowlink.set(node, Math.min(lowlink.get(node), lowlink.get(next)));
            } else if (onStack.has(next)) {
                lowlink.set(node, Math.min(lowlink.get(node), index.get(next)));
            }
        }

        if (lowlink.get(node) === index.get(node)) {
            const component = [];
            while (true) {
                const member = stack.pop();
                onStack.delete(member);
                component.push(member);
                if (member === node) break;
            }
            const hasSelfLoop = component.length === 1 && (adj.get(node) ?? []).includes(node);
            if (component.length > 1 || hasSelfLoop) {
                sccs.push(new Set(component));
            }
        }
    }

    for (const node of [...adj.keys()].sort(asciiOrder)) {
        if (!index.has(node)) visit(node);
    }

    const edges = [];
    for (const component of sccs) {
        for (const from of component) {
            for (const to of adj.get(from) ?? []) {
                if (component.has(to)) {
                    edges.push(`${from} -> ${to}`);
                }
            }
        }
    }
    return edges.sort(asciiOrder);
}

/** Verify `src/` has no cyclic runtime import edges. */
export function checkCycles(metafile, options) {
    const actual = findCycleEdges(metafile, options);
    if (actual.length === 0) return;
    const list = actual.map((edge) => `  - ${edge}`).join("\n");
    throw new Error(`Runtime import cycle edge(s) in src/:\n${list}`);
}
