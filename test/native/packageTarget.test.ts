import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { parse } from "acorn";

const EXPECTED_PRIVILEGES = [
    "http://developer.samsung.com/privilege/productinfo",
    "http://tizen.org/privilege/application.launch",
    "http://tizen.org/privilege/filesystem.read",
    "http://tizen.org/privilege/filesystem.write",
    "http://tizen.org/privilege/internet",
    "http://tizen.org/privilege/tv.inputdevice",
];
const TMDB_LOGO_SHA256 = "8e7b30f73a4020692ccca9c88bafe5dcb6f8a62a4c6bc55cd9ba82bb2cd95f6c";

const staged = (path: string): string => readFileSync(new URL(`../../dist/wgt/${path}`, import.meta.url), "utf8");

test("the Auger widget declares a Tizen 4.0 install floor", () => {
    const config = readFileSync(new URL("../../dist/wgt/config.xml", import.meta.url), "utf8");
    assert.match(config, /<tizen:application\b[^>]*\brequired_version="4\.0"/);
    assert.match(config, /<tizen:application\b[^>]*\bid="AugerTv001\.Auger" package="AugerTv001"/);
});

test("the package requests only the six allowed privileges and enables hardware keys", () => {
    for (const rel of ["../../app/config.xml", "../../dist/wgt/config.xml"]) {
        const config = readFileSync(new URL(rel, import.meta.url), "utf8").replace(/<!--[\s\S]*?-->/g, "");
        const privilegeTags = Array.from(config.matchAll(/<tizen:privilege\b([^>]*)>/g));
        const privileges = privilegeTags.map(match => {
            const nameMatch = match[1]?.match(/\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/);
            assert.ok(nameMatch, `${rel} privilege tag must declare a quoted name attribute`);
            return nameMatch[1] ?? nameMatch[2]!;
        }).sort();
        assert.deepEqual(privileges, EXPECTED_PRIVILEGES, `${rel} privilege list`);
        assert.match(config, /<tizen:setting\b[^>]*\bhwkey-event\s*=\s*(?:"enable"|'enable')/, `${rel} enables hwkey-event`);
    }
});

test("index.html loads Samsung webapis, then the loader that picks a bundle", () => {
    for (const rel of ["../../app/index.html", "../../dist/wgt/index.html"]) {
        const html = readFileSync(new URL(rel, import.meta.url), "utf8");
        const webapisIndex = html.indexOf('<script src="$WEBAPIS/webapis/webapis.js"></script>');
        const bootIndex = html.indexOf('<script src="boot.js"></script>');
        assert.ok(webapisIndex >= 0, `${rel} loads $WEBAPIS/webapis/webapis.js`);
        assert.ok(bootIndex > webapisIndex, `${rel} loads boot.js after webapis.js`);
        assert.doesNotMatch(html, /js\/main/, `${rel} leaves the bundle to boot.js`);
    }
});

/** What boot.js adds to the page on an engine with these features. */
function booted(engine: { readonly hasOwn: boolean; readonly abortSignal: boolean; readonly has: boolean }): string[] {
    const written: string[] = [];
    runInNewContext(staged("boot.js"), {
        Object: engine.hasOwn ? { hasOwn: () => true } : {},
        ...(engine.abortSignal ? { AbortSignal: { prototype: { throwIfAborted: () => undefined } } } : {}),
        CSS: { supports: (query: string) => engine.has && query === "selector(:has(*))" },
        document: { write: (html: string) => written.push(html) },
        window: {},
    });
    return Array.from(written.join("").matchAll(/(?:href|src)="([^"]+)"/g), match => match[1] ?? "");
}

test("boot.js is ES5 and gives a Tizen 8.0 engine its own bundle and any older one the lowered bundle", () => {
    parse(staged("boot.js"), { ecmaVersion: 5, sourceType: "script" });
    const lowered = ["js/main-legacy.css", "js/legacy-dom.js", "js/main-legacy.js"];
    const modern = { hasOwn: true, abortSignal: true, has: true };
    assert.deepEqual(booted(modern), ["js/main.css", "js/main.js"]);
    for (const feature of ["hasOwn", "abortSignal", "has"]) {
        assert.deepEqual(booted({ ...modern, [feature]: false }), lowered, `missing only ${feature}`);
    }
    assert.deepEqual(booted({ hasOwn: true, abortSignal: false, has: false }), lowered, "Tizen 7.0, Chromium 94");
    assert.deepEqual(booted({ hasOwn: false, abortSignal: false, has: false }), lowered, "Tizen 4.0 and 5.0, Chromium 56 and 63");
});

const startupAssets = {
    lowered: ["js/main-legacy.css", "js/legacy-dom.js", "js/main-legacy.js"],
    modern: ["js/main.css", "js/main.js"],
} as const;

type SamsungEngine = Parameters<typeof booted>[0] & {
    readonly tizen: string;
    readonly chromium: number;
    readonly bundle: keyof typeof startupAssets;
};

const samsungEngines: readonly SamsungEngine[] = [
    { tizen: "4.0", chromium: 56, hasOwn: false, abortSignal: false, has: false, bundle: "lowered" },
    { tizen: "5.0", chromium: 63, hasOwn: false, abortSignal: false, has: false, bundle: "lowered" },
    { tizen: "5.5", chromium: 69, hasOwn: false, abortSignal: false, has: false, bundle: "lowered" },
    { tizen: "6.0", chromium: 76, hasOwn: false, abortSignal: false, has: false, bundle: "lowered" },
    { tizen: "6.5", chromium: 85, hasOwn: false, abortSignal: false, has: false, bundle: "lowered" },
    { tizen: "7.0", chromium: 94, hasOwn: true, abortSignal: false, has: false, bundle: "lowered" },
    { tizen: "8.0", chromium: 108, hasOwn: true, abortSignal: true, has: true, bundle: "modern" },
    { tizen: "9.0", chromium: 120, hasOwn: true, abortSignal: true, has: true, bundle: "modern" },
    { tizen: "10.0", chromium: 130, hasOwn: true, abortSignal: true, has: true, bundle: "modern" },
];

test("the nine Samsung TV engines first use the modern bundle at Tizen 8.0", () => {
    assert.equal(samsungEngines.length, 9);
    assert.equal(new Set(samsungEngines.map(engine => `${engine.tizen}:${engine.chromium}`)).size, 9);
    const firstModern = samsungEngines.find(engine => booted(engine).join() === startupAssets.modern.join());
    assert.deepEqual([firstModern?.tizen, firstModern?.chromium], ["8.0", 108]);
});

for (const engine of samsungEngines) {
    test(`boot.js loads the ${engine.bundle} bundle on Tizen ${engine.tizen} (Chromium ${engine.chromium})`, () => {
        assert.deepEqual(booted(engine), startupAssets[engine.bundle]);
    });
}

test("the Tizen 8.0 bundle carries none of the older TVs' code and keeps its own CSS", () => {
    const script = staged("js/main.js"), css = staged("js/main.css");
    // Text only the code of core-js, abortcontroller-polyfill and FormatJS holds: Acknowledgements names all three on every TV.
    for (const polyfill of ["__core-js_shared__", "signal is aborted without reason", "initializedLocale"]) {
        assert.equal(staged("js/main-legacy.js").includes(polyfill), true, `${polyfill} still marks the polyfill`);
        assert.equal(script.includes(polyfill), false, polyfill);
    }
    assert.match(css, /:has\(/);
    assert.match(css, /[^-]gap:/);
    assert.doesNotMatch(css, /--tz-/);
});

test("the legacy script parses as ES2017 and has no Unicode property escapes", () => {
    const script = staged("js/main-legacy.js");
    parse(script, { ecmaVersion: 2017, sourceType: "script" });
    assert.doesNotMatch(script, /\\[pP]\{/);
});

test("the legacy script never constructs a lookbehind on Chromium 56", () => {
    assert.equal(/\(\?<[!=]/.test(staged("js/main-legacy.js")), false);
});

test("legacy selectors, layout and DOM queries work without Grid or :focus-within", () => {
    const css = staged("js/main-legacy.css");
    assert.equal(/:focus-within|::placeholder/.test(css + staged("js/legacy-dom.js")), false);
    assert.match(css, /@supports not \(display: grid\)/);
    assert.doesNotMatch(css, /:(?:has|is|where)\(|[^-]gap:|(?:margin|padding|border|inset)-(?:inline|block)|\bmax\(|\dcq/);
    assert.match(css, /@supports not \(appearance: none\)/);
    parse(staged("js/legacy-dom.js"), { ecmaVersion: 5, sourceType: "script" });
});

test("the WGT stage ships the unmodified TMDB logo asset", () => {
    for (const rel of ["../../app/third-party/tmdb-logo.svg", "../../dist/wgt/third-party/tmdb-logo.svg"]) {
        const hash = createHash("sha256").update(readFileSync(new URL(rel, import.meta.url))).digest("hex");
        assert.equal(hash, TMDB_LOGO_SHA256, `${rel} SHA-256`);
    }
});

test("production startup keeps hidden audiobook code disabled", () => {
    const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
    const bootstrap = readFileSync(new URL("../../src/bootstrap.ts", import.meta.url), "utf8");
    const platform = readFileSync(new URL("../../src/platform.ts", import.meta.url), "utf8");
    assert.doesNotMatch(main, /\ballowAudiobooks\b/);
    assert.doesNotMatch(bootstrap, /\ballowAudiobooks\b/);
    assert.doesNotMatch(platform, /\ballowAudiobooks\b/);
});

test("the package allows generated artwork and its own player without relaxing scripts", () => {
    const config = readFileSync(new URL("../../dist/wgt/config.xml", import.meta.url), "utf8");
    const policy = config.match(/<tizen:content-security-policy>([^<]+)<\/tizen:content-security-policy>/)?.[1];
    assert.ok(policy, "the package declares its content policy");
    const directives = Object.fromEntries(policy.split(";").filter(part => part.trim()).map(part => {
        const [name, ...sources] = part.trim().split(/\s+/);
        return [name, sources];
    }));
    assert.deepEqual(directives, {
        "default-src": ["*"],
        "script-src": ["'self'"],
        "style-src": ["'self'"],
        "img-src": ["*", "data:"],
        "object-src": ["'self'"],
    });
});

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

function prepareBuild(workDir: string): void {
    const nodeModulesDir = dirname(dirname(dirname(fileURLToPath(import.meta.resolve("esbuild")))));
    cpSync(join(repoRoot, "app"), join(workDir, "app"), { recursive: true });
    cpSync(join(repoRoot, "shared"), join(workDir, "shared"), { recursive: true });
    mkdirSync(join(workDir, "scripts"));
    for (const script of ["build.mjs", "catalog-files.ts", "check-cycles.mjs", "legacy-target.ts", "lower-css.ts", "lower-font.ts", "lower-regex.ts", "update-shell.ts"]) {
        cpSync(join(repoRoot, "scripts", script), join(workDir, "scripts", script));
    }
    symlinkSync(nodeModulesDir, join(workDir, "node_modules"));
}

const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);

function runBuild(workDir: string): void {
    execFileSync(process.execPath, [join(workDir, "scripts", "build.mjs")], {
        cwd: workDir,
        env: cleanEnv,
        stdio: ["ignore", "ignore", "pipe"],
    });
}

test("a manifest that disagrees with the legacy engine stops the build", () => {
    const workDir = mkdtempSync(join(tmpdir(), "auger-build-floor-"));
    try {
        prepareBuild(workDir);
        const manifest = join(workDir, "app/config.xml");
        writeFileSync(manifest, readFileSync(manifest, "utf8").replace('required_version="4.0"', 'required_version="5.0"'));
        assert.throws(() => runBuild(workDir), /required_version=4\.0/);
    } finally {
        rmSync(workDir, { recursive: true, force: true });
    }
});

test("build rejects a runtime import cycle reachable only from the legacy entry point", () => {
    const workDir = mkdtempSync(join(tmpdir(), "auger-build-cycle-"));
    try {
        prepareBuild(workDir);
        const src = join(workDir, "src");
        cpSync(join(repoRoot, "src"), src, { recursive: true });
        appendFileSync(join(src, "mainLegacy.ts"), '\nimport "./legacyCycleA.ts";\n');
        writeFileSync(join(src, "legacyCycleA.ts"), 'import "./legacyCycleB.ts";\n');
        writeFileSync(join(src, "legacyCycleB.ts"), 'import "./legacyCycleA.ts";\n');

        assert.throws(() => runBuild(workDir), /Runtime import cycle edge\(s\) in src\/[\s\S]*src\/legacyCycleA\.ts -> src\/legacyCycleB\.ts/);
    } finally {
        rmSync(workDir, { recursive: true, force: true });
    }
});

test("build stamps staged config.xml and APP_VERSION from an exact release tag without dirtying app/config.xml", () => {
    const workDir = mkdtempSync(join(tmpdir(), "auger-build-version-"));
    try {
        prepareBuild(workDir);
        symlinkSync(join(repoRoot, "src"), join(workDir, "src"));
        const gitEnv = {
            ...cleanEnv,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
        };
        const git = (...args: string[]) => execFileSync("git", args, { cwd: workDir, env: gitEnv, stdio: "ignore" });
        git("init", "--quiet", "--initial-branch=main");
        git("commit", "--quiet", "--allow-empty", "-m", "chore: initial");
        git("tag", "v0.11.0-rc.1");
        git("tag", "v256.0.0");
        runBuild(workDir);
        assert.match(readFileSync(join(workDir, "dist", "wgt", "config.xml"), "utf8"), /<widget\b[^>]*\bversion="0\.0\.1"/);

        git("tag", "v0.9.0");
        git("tag", "v0.10.0");
        runBuild(workDir);
        const stagedConfig = readFileSync(join(workDir, "dist", "wgt", "config.xml"), "utf8");
        assert.match(stagedConfig, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
        assert.match(stagedConfig, /\brequired_version="4\.0"/);
        assert.match(stagedConfig, /<widget\b[^>]*\bversion="0\.10\.0"/);
        assert.match(readFileSync(join(workDir, "app", "config.xml"), "utf8"), /<widget\b[^>]*\bversion="0\.0\.1"/);
        for (const bundle of ["main.js", "main-legacy.js"]) {
            assert.match(readFileSync(join(workDir, "dist", "wgt", "js", bundle), "utf8"), /"0\.10\.0"/, bundle);
        }

        const sourceConfig = readFileSync(join(workDir, "app", "config.xml"), "utf8");
        writeFileSync(
            join(workDir, "app", "config.xml"),
            sourceConfig.replace(/(<widget\b[^>]*\bversion=")[^"]+(")/, "$11.2.3$2"),
        );
        runBuild(workDir);
        assert.match(readFileSync(join(workDir, "dist", "wgt", "config.xml"), "utf8"), /<widget\b[^>]*\bversion="1\.2\.3"/);
    } finally {
        rmSync(workDir, { recursive: true, force: true });
    }
});
