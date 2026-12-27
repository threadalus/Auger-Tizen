import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Browser } from "playwright";
import { suiteBrowser } from "../ui/support/tv.ts";

const SUITE_LOCK = "/tmp/auger-ui-suite.lock";

function liveSuiteLock(): boolean {
    if (!existsSync(SUITE_LOCK)) return false;
    try {
        const holder = JSON.parse(readFileSync(`${SUITE_LOCK}/owner.json`, "utf8")) as { pid: number };
        try {
            process.kill(holder.pid, 0);
            return true;
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === "EPERM";
        }
    } catch {
        return true;
    }
}

const LAUNCH_PRELOAD = pathToFileURL(resolve("test/native/support/recordChromiumLaunch.mjs")).href;

/** Empty browsers path so this child cannot start Chromium from the host cache. */
function isolatedUiEnv(): { env: NodeJS.ProcessEnv; dir: string; launchMarker: string } {
    const dir = mkdtempSync(join(tmpdir(), "auger-empty-browsers-"));
    const launchMarker = join(dir, "chromium-launch");
    const nodeOptions = [process.env.NODE_OPTIONS, `--import ${LAUNCH_PRELOAD}`].filter(Boolean).join(" ");
    return {
        dir,
        launchMarker,
        env: {
            ...process.env,
            AUGER_CHROMIUM_LAUNCH_MARKER: launchMarker,
            NODE_OPTIONS: nodeOptions,
            PLAYWRIGHT_BROWSERS_PATH: dir,
        },
    };
}

async function run(args: readonly string[], timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; output: string; elapsedMs: number }> {
    const started = Date.now();
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill("SIGTERM");
            reject(new Error(`UI run exceeded ${timeoutMs}ms:\n${output}`));
        }, timeoutMs);
        child.on("exit", (exitCode) => {
            clearTimeout(timer);
            resolve(exitCode);
        });
        child.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
    return { code, output, elapsedMs: Date.now() - started };
}

test("suiteBrowser does not launch until a test uses it, and close is a no-op before that", async () => {
    let launches = 0;
    const start = async () => {
        launches++;
        return { close: async () => undefined, newPage: async () => ({}) } as unknown as Browser;
    };
    const unused = suiteBrowser(start);
    await unused.close();
    assert.equal(launches, 0);
    const browser = suiteBrowser(start);
    await browser.newPage();
    assert.equal(launches, 1);
    await browser.newPage();
    assert.equal(launches, 1);
    await browser.close();
    await assert.rejects(() => browser.newPage(), /suiteBrowser is closed/);
    assert.equal(launches, 1);
});

test("close during an in-flight launch closes the browser once it lands", async () => {
    let resolveLaunch!: (browser: Browser) => void;
    let closes = 0;
    const fake = { close: async () => { closes++; }, newPage: async () => ({}) } as unknown as Browser;
    const browser = suiteBrowser(() => new Promise<Browser>((resolve) => { resolveLaunch = resolve; }));
    const page = browser.newPage();
    const closing = browser.close();
    resolveLaunch(fake);
    await closing;
    await page;
    assert.equal(closes, 1);
    await assert.rejects(() => browser.newPage(), /suiteBrowser is closed/);
});

test("a failed suiteBrowser launch can be retried, and close still returns", async () => {
    let attempts = 0;
    const fake = { close: async () => undefined, newPage: async () => ({}) } as unknown as Browser;
    const browser = suiteBrowser(async () => {
        attempts++;
        if (attempts === 1) throw new Error("launch failed");
        return fake;
    });
    await assert.rejects(() => browser.newPage(), /launch failed/);
    await browser.newPage();
    assert.equal(attempts, 2);
    await browser.close();
});

test("close during a failing in-flight launch still returns", async () => {
    let rejectLaunch!: (error: Error) => void;
    const browser = suiteBrowser(() => new Promise<Browser>((_resolve, reject) => { rejectLaunch = reject; }));
    const page = browser.newPage();
    const pageRejection = assert.rejects(page, /launch failed/);
    const closing = browser.close();
    rejectLaunch(new Error("launch failed"));
    await pageRejection;
    await closing;
});

test("Chromium launch fails when PLAYWRIGHT_BROWSERS_PATH is an empty directory", { timeout: 30000 }, async () => {
    const isolated = isolatedUiEnv();
    try {
        const result = await run(["--input-type=module", "-e", "const { chromium } = await import('playwright'); await chromium.launch();"], 20000, isolated.env);
        assert.notEqual(result.code, 0, result.output);
        assert.match(result.output, /Executable doesn't exist/);
        assert.equal(existsSync(isolated.launchMarker), true);
    } finally {
        rmSync(isolated.dir, { recursive: true, force: true });
    }
});

test("a swallowed suiteBrowser launch still records the Chromium launch marker", { timeout: 30000 }, async () => {
    const isolated = isolatedUiEnv();
    try {
        const result = await run(["--input-type=module", "-e", "const { suiteBrowser } = await import('./test/ui/support/tv.ts'); const browser = suiteBrowser(); const page = browser.newPage(); await browser.close(); await page.catch(() => {});"], 20000, isolated.env);
        assert.equal(result.code, 0, result.output);
        assert.equal(existsSync(isolated.launchMarker), true);
    } finally {
        rmSync(isolated.dir, { recursive: true, force: true });
    }
});

test("an unmatched --test-name-pattern exits without launching Chromium", { timeout: 30000 }, async () => {
    const isolated = isolatedUiEnv();
    try {
        // CI native checks install no Playwright browsers. node --test is the same unmatched path CI shards use.
        // An empty PLAYWRIGHT_BROWSERS_PATH makes an accidental launch fail even when the host cache is populated.
        const result = await run(["--test", "--test-timeout=60000", "--test-name-pattern=NO_SUCH_TEST_XYZ_FLEET1026", "test/ui/app.test.ts"], 20000, isolated.env);
        assert.equal(result.code, 0, result.output);
        assert.ok(result.elapsedMs < 20000, `unmatched run took ${result.elapsedMs}ms`);
        assert.doesNotMatch(result.output, /Cannot read properties of undefined \(reading 'close'\)/);
        assert.equal(existsSync(isolated.launchMarker), false, "unmatched run attempted to launch Chromium");
    } finally {
        rmSync(isolated.dir, { recursive: true, force: true });
    }
});

test("run-ui-tests releases the suite lock after an unmatched --test-name-pattern", { timeout: 30000 }, async (t) => {
    if (liveSuiteLock()) {
        t.skip("another UI suite holds the lock");
        return;
    }
    const isolated = isolatedUiEnv();
    try {
        const result = await run(["scripts/run-ui-tests.ts", "--test-name-pattern=NO_SUCH_TEST_XYZ_FLEET1026", "test/ui/app.test.ts"], 20000, isolated.env);
        assert.equal(result.code, 0, result.output);
        assert.ok(result.elapsedMs < 20000, `unmatched run took ${result.elapsedMs}ms`);
        assert.equal(existsSync(SUITE_LOCK), false);
        assert.equal(existsSync(isolated.launchMarker), false, "unmatched run attempted to launch Chromium");
    } finally {
        rmSync(isolated.dir, { recursive: true, force: true });
    }
});
