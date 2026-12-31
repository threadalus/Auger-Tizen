import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { cpSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeCatalogFiles } from "./catalog-files.ts";
import { checkCycles } from "./check-cycles.mjs";
import { LEGACY_TARGET } from "./legacy-target.ts";
import { lowerCss } from "./lower-css.ts";
import { lowerFont } from "./lower-font.ts";
import { lowerRegex } from "./lower-regex.ts";
import { updateShell } from "./update-shell.ts";

const DEFAULT_VERSION = "0.0.1";
const WIDGET_VERSION = /(<widget\b[^>]*\bversion=")([^"]+)(")/;
const EXACT_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function headReleaseVersion(cwd) {
    try {
        const tags = execFileSync("git", ["tag", "--points-at", "HEAD", "--list", "v*"], {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).split(/\s+/);
        let best;
        for (const tag of tags) {
            const match = EXACT_TAG.exec(tag);
            if (!match) continue;
            const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
            if (parts[0] > 255 || parts[1] > 255 || parts[2] > 65535) continue;
            if (
                !best ||
                parts[0] > best[0] ||
                (parts[0] === best[0] && (parts[1] > best[1] || (parts[1] === best[1] && parts[2] > best[2])))
            ) {
                best = parts;
            }
        }
        return best ? best.join(".") : undefined;
    } catch {
        return undefined;
    }
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stageDir = join(root, "dist", "wgt");
const config = readFileSync(join(root, "app", "config.xml"), "utf8");
if (/<tizen:application\b[^>]*\brequired_version="([^"]+)"/.exec(config)?.[1] !== LEGACY_TARGET.requiredVersion) {
    throw new Error("app/config.xml must declare required_version=" + LEGACY_TARGET.requiredVersion);
}
const configVersion = WIDGET_VERSION.exec(config)?.[2];
if (configVersion === undefined) {
    throw new Error("The Tizen package version is missing");
}
const version = configVersion === DEFAULT_VERSION ? (headReleaseVersion(root) ?? configVersion) : configVersion;

rmSync(stageDir, { recursive: true, force: true });
cpSync(join(root, "app"), stageDir, { recursive: true });
if (version !== configVersion) {
    writeFileSync(join(stageDir, "config.xml"), config.replace(WIDGET_VERSION, `$1${version}$3`));
}

const bundle = (entry, outfile, target) => build({
    absWorkingDir: root,
    entryPoints: [join(root, "src", entry)],
    outfile: join(stageDir, "js", outfile),
    bundle: true,
    format: "iife",
    target,
    // app/fonts is copied beside js/; the stylesheet's relative URL must stay as written.
    external: ["../fonts/*"],
    define: { APP_VERSION: JSON.stringify(version), LEGACY_REGEX: target === LEGACY_TARGET.engine ? "true" : "undefined", ...(target === LEGACY_TARGET.engine ? {} : { UPDATE_SHELL: JSON.stringify(updateShell()) }) },
    metafile: true,
    logLevel: "info"
});
const results = await Promise.all([
    bundle("main.ts", "main.js", "chrome108"),
    bundle("mainLegacy.ts", "main-legacy.js", LEGACY_TARGET.engine),
]);
lowerRegex(join(stageDir, "js", "main-legacy.js"));
lowerCss(join(stageDir, "js", "main-legacy.css"), join(stageDir, "js", "legacy-dom.js"));
lowerFont(join(stageDir, "fonts", "InterVariable.woff2"), join(stageDir, "fonts", "InterVariable-legacy.woff2"));

for (const result of results) {
    checkCycles(result.metafile, { rootDir: root, srcDir: realpathSync(join(root, "src")) });
}

// English is in both bundles; every other language is its own file, loaded when it is the language shown.
writeCatalogFiles(join(stageDir, "catalog"));
