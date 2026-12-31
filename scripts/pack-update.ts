// Packs dist/wgt into the in-app update a release carries. Run after the build: node scripts/pack-update.ts <folder>
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { updateShell } from "./update-shell.ts";

const STAGED = fileURLToPath(new URL("../dist/wgt/", import.meta.url));

const about = (bin: Buffer) => ({ bytes: bin.length, sha256: createHash("sha256").update(bin).digest("hex") });

/** The files for each bundle, and the text `sign-update.ts` signs. Older TVs cannot unpack gzip, so theirs is plain. */
export function packUpdate(staged = STAGED): { readonly bin: Buffer; readonly legacy: Buffer; readonly payload: string } {
    const version = /<widget\b[^>]*\bversion="([^"]+)"/.exec(readFileSync(join(staged, "config.xml"), "utf8"))?.[1];
    if (version === undefined) throw new Error("The Tizen package version is missing");
    const catalogs = readdirSync(join(staged, "catalog")).sort().map((name) => `catalog/${name}`);
    const pack = (...names: string[]): Buffer => Buffer.from(JSON.stringify(Object.fromEntries([...names, ...catalogs].map((name) => [name, readFileSync(join(staged, name), "utf8")]))));
    const bin = gzipSync(pack("js/main.js", "js/main.css"), { level: 9 });
    const legacy = pack("js/main-legacy.js", "js/main-legacy.css", "js/legacy-dom.js");
    return { bin, legacy, payload: JSON.stringify({ version, shell: updateShell(), ...about(bin), legacy: about(legacy) }) };
}

if (import.meta.main) {
    const folder = process.argv[2];
    if (folder === undefined) throw new Error("Usage: node scripts/pack-update.ts <folder>");
    mkdirSync(folder, { recursive: true });
    const { bin, legacy, payload } = packUpdate();
    writeFileSync(join(folder, "Auger-update.bin"), bin);
    writeFileSync(join(folder, "Auger-update.legacy.bin"), legacy);
    writeFileSync(join(folder, "payload.json"), payload);
    console.log(payload);
}
