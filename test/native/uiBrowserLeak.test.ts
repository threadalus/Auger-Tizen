import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";
import type { Browser } from "playwright";
import { suiteBrowser } from "../ui/support/tv.ts";

function playwrightChrome(): string {
    const headless = spawnSync("pgrep", ["-lf", "chrome-headless-shell"], { encoding: "utf8" });
    const shell = spawnSync("pgrep", ["-lf", "headless_shell"], { encoding: "utf8" });
    return `${headless.stdout ?? ""}${shell.stdout ?? ""}`.trim();
}

async function run(args: readonly string[], timeoutMs: number): Promise<{ code: number | null; output: string; elapsedMs: number }> {
    const started = Date.now();
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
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
    const browser = suiteBrowser(async () => {
        launches++;
        return { close: async () => undefined, newPage: async () => ({}) } as unknown as Browser;
    });
    await browser.close();
    assert.equal(launches, 0);
    await browser.newPage();
    assert.equal(launches, 1);
    await browser.newPage();
    assert.equal(launches, 1);
    await browser.close();
});

test("an unmatched --test-name-pattern exits without launching Chromium", { timeout: 30000 }, async () => {
    const beforeChrome = playwrightChrome();
    // CI native checks install no Playwright browsers. node --test is the same unmatched path CI shards use.
    const result = await run(["--test", "--test-timeout=60000", "--test-name-pattern=NO_SUCH_TEST_XYZ_FLEET1026", "test/ui/app.test.ts"], 20000);
    assert.equal(result.code, 0, result.output);
    assert.ok(result.elapsedMs < 20000, `unmatched run took ${result.elapsedMs}ms`);
    assert.equal(playwrightChrome(), beforeChrome);
    assert.doesNotMatch(result.output, /Cannot read properties of undefined \(reading 'close'\)/);
});

test("run-ui-tests releases the suite lock after an unmatched --test-name-pattern", { timeout: 30000 }, async (t) => {
    if (existsSync("/tmp/auger-ui-suite.lock")) {
        t.skip("another UI suite holds the lock");
        return;
    }
    const beforeChrome = playwrightChrome();
    const result = await run(["scripts/run-ui-tests.ts", "--test-name-pattern=NO_SUCH_TEST_XYZ_FLEET1026", "test/ui/app.test.ts"], 20000);
    assert.equal(result.code, 0, result.output);
    assert.ok(result.elapsedMs < 20000, `unmatched run took ${result.elapsedMs}ms`);
    assert.equal(existsSync("/tmp/auger-ui-suite.lock"), false);
    assert.equal(playwrightChrome(), beforeChrome);
});
