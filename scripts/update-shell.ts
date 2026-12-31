// Names the parts of the app that an in-app update cannot replace. When any of them changes, the release needs a new package.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../app/", import.meta.url));

export function updateShell(root = APP): string {
    const hash = createHash("sha256");
    // Notices and readmes do not change how the app runs.
    const names = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !/\.(?:txt|md)$|^\./.test(entry.name))
        .map((entry) => `${entry.parentPath}/${entry.name}`.replace(/\/+/g, "/").slice(root.length)).sort();
    for (const name of names) {
        const content = readFileSync(root + name);
        hash.update(`${name}\0`);
        // Every release writes its own version here.
        hash.update(name === "config.xml" ? content.toString("utf8").replace(/(<widget\b[^>]*\bversion=")[^"]+/, "$1") : content);
        hash.update("\0");
    }
    return hash.digest("hex").slice(0, 16);
}
