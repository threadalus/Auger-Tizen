// Packs dist/wgt into the in-app update a release carries. Run after the build: node scripts/pack-update.ts <folder>
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { updateShell } from "./update-shell.ts";

const STAGED = fileURLToPath(new URL("../dist/wgt/", import.meta.url));

/** The files, and the text `sign-update.ts` signs. */
export function packUpdate(staged = STAGED): { readonly bin: Buffer; readonly payload: string } {
    const version = /<widget\b[^>]*\bversion="([^"]+)"/.exec(readFileSync(join(staged, "config.xml"), "utf8"))?.[1];
    if (version === undefined) throw new Error("The Tizen package version is missing");
    const names = ["js/main.js", "js/main.css", ...readdirSync(join(staged, "catalog")).sort().map((name) => `catalog/${name}`)];
    const bin = gzipSync(JSON.stringify(Object.fromEntries(names.map((name) => [name, readFileSync(join(staged, name), "utf8")]))), { level: 9 });
    return { bin, payload: JSON.stringify({ version, shell: updateShell(), bytes: bin.length, sha256: createHash("sha256").update(bin).digest("hex") }) };
}

if (import.meta.main) {
    const folder = process.argv[2];
    if (folder === undefined) throw new Error("Usage: node scripts/pack-update.ts <folder>");
    mkdirSync(folder, { recursive: true });
    const { bin, payload } = packUpdate();
    writeFileSync(join(folder, "Auger-update.bin"), bin);
    writeFileSync(join(folder, "payload.json"), payload);
    console.log(payload);
}
