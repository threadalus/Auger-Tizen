import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { gunzipSync, gzipSync } from "node:zlib";
import { packUpdate } from "../../scripts/pack-update.ts";
import { signUpdate } from "../../scripts/sign-update.ts";
import { updateShell } from "../../scripts/update-shell.ts";
import { installUpdate, updateUrl, type TizenFiles, type UpdateEnvironment } from "../../src/appUpdate.ts";
import type { PublicStorage } from "../../src/session/deviceIdentity.ts";

const pair = () => generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const keys = pair();
const PUBLIC_KEY = keys.publicKey.toString("base64");
const CONTENTS = { "js/main.js": "run('é')", "js/main.css": "@font-face{src:url(\"../fonts/Inter.woff2\")}", "catalog/fr.js": "fr" };

function store(entries: Record<string, string> = {}): PublicStorage & { readonly map: Map<string, string> } {
    const map = new Map(Object.entries(entries));
    return { map, getItem: (key) => map.get(key) ?? null, setItem: (key, value) => { map.set(key, value); }, removeItem: (key) => { map.delete(key); } };
}

class Files implements TizenFiles {
    readonly saved = new Map<string, Uint8Array>();
    writes = 0;
    failAfter = Infinity;
    openFile(path: string) {
        let data = new Uint8Array();
        this.saved.set(path, data);
        return {
            writeData: (more: Uint8Array) => {
                if (++this.writes > this.failAfter) throw new Error("No space");
                data = new Uint8Array([...data, ...more]);
                this.saved.set(path, data);
            },
            close: () => undefined,
        };
    }
    listDirectory(path: string, done: (names: readonly string[]) => void, failed: (error: unknown) => void) {
        const names = new Set([...this.saved.keys()].filter((name) => name.startsWith(`${path}/`)).map((name) => name.slice(path.length + 1).split("/")[0] ?? ""));
        if (names.size === 0) failed(new Error("NotFound")); else done([...names]);
    }
    deleteDirectory(path: string, _recursive: boolean, done: () => void) {
        for (const name of this.saved.keys()) if (name.startsWith(`${path}/`)) this.saved.delete(name);
        done();
    }
    text(path: string): string | undefined {
        const data = this.saved.get(path);
        return data === undefined ? undefined : new TextDecoder().decode(data);
    }
}

const LEGACY = { "js/main-legacy.js": "run('é')", "js/main-legacy.css": "@font-face{src:url(\"../fonts/Inter-legacy.woff2\")}", "js/legacy-dom.js": "dom", "catalog/fr.js": "fr" };

interface Release { readonly manifest?: object; readonly plain?: Buffer; readonly contents?: object; readonly bin?: Buffer; readonly privateKey?: string; readonly status?: number; readonly envelope?: string }

function setUp(release: Release = {}, over: Partial<UpdateEnvironment> = {}) {
    const bin = gzipSync(JSON.stringify(release.contents ?? CONTENTS));
    const plain = Buffer.from(JSON.stringify(LEGACY));
    const about = (data: Buffer) => ({ bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
    const payload = JSON.stringify({ version: "1.25.0", shell: "s1", ...about(bin), legacy: about(plain), ...release.manifest });
    const signer = release.privateKey === undefined ? keys : { privateKey: release.privateKey, publicKey: undefined };
    const envelope = release.envelope ?? (signer.publicKey === undefined
        ? signUpdate(payload, signer.privateKey, otherPublic)
        : signUpdate(payload, signer.privateKey, PUBLIC_KEY));
    const asked: string[] = [];
    const files = new Files();
    const storage = store();
    const env: UpdateEnvironment = {
        fetch: (url) => {
            asked.push(String(url));
            return Promise.resolve(String(url).endsWith(".json") ? new Response(envelope, { status: release.status ?? 200 }) : new Response(new Uint8Array(String(url).endsWith("legacy.bin") ? release.plain ?? plain : release.bin ?? bin)));
        },
        storage, files, boot: { package: "1.24.0@5" }, shell: "s1", publicKey: PUBLIC_KEY, documentBase: "file:///index.html", ...over,
    };
    return { env, files, storage, asked, install: (signal = new AbortController().signal, progress = (_share: number): void => undefined) => installUpdate("1.25.0", env, progress, signal) };
}
const other = pair();
const otherPublic = other.publicKey.toString("base64");

test("a signed update is saved whole, then marked for this install's next start", async () => {
    const { files, storage, asked, install } = setUp();
    const shares: number[] = [];
    assert.equal(await install(undefined, (share) => shares.push(share)), "ready");
    assert.deepEqual(asked, [updateUrl("1.25.0", "json"), updateUrl("1.25.0", "bin")]);
    assert.equal(files.text("wgt-private/updates/1.25.0/js/main.js"), "run('é')");
    assert.equal(files.text("wgt-private/updates/1.25.0/js/main.css"), "@font-face{src:url(\"file:///fonts/Inter.woff2\")}", "the fonts stay in the package");
    assert.equal(files.text("wgt-private/updates/1.25.0/catalog/fr.js"), "fr");
    assert.deepEqual([...storage.map], [["auger.update.ready", "1.25.0 1.24.0@5"]]);
    assert.equal(shares.at(-1), 1);
});

for (const [name, release] of Object.entries({
    "signed by another key": { privateKey: other.privateKey },
    "whose manifest was edited after signing": { envelope: JSON.stringify({ ...JSON.parse(signUpdate("{\"version\":\"1.0.0\"}", keys.privateKey, PUBLIC_KEY)) as object, payload: "{\"version\":\"1.25.0\"}" }) },
    "with a malformed manifest": { envelope: "{}" },
    "that is really an older release": { manifest: { version: "1.20.0" } },
    "whose content differs from the manifest": { bin: gzipSync("{\"js/main.js\":\"x\"}") },
    "of the right length but altered": { manifest: { sha256: "0".repeat(64) } },
    "that arrives cut short": { bin: gzipSync(JSON.stringify(CONTENTS)).subarray(0, 40) },
    "that names a file outside its folder": { contents: { ...CONTENTS, "../boot.js": "x" } },
    "without its script": { contents: { "js/main.css": "" } },
    "from a server that is failing": { status: 503 },
} satisfies Record<string, Release>)) {
    test(`an update ${name} fails and saves nothing`, async () => {
        const { files, storage, install } = setUp(release);
        assert.equal(await install(), "failed");
        assert.equal(files.saved.size, 0);
        assert.equal(storage.map.size, 0);
    });
}

for (const [name, release, over] of [
    ["from before in-app updates", { status: 404 }, {}],
    ["that needs a new package", { manifest: { shell: "s2" } }, {}],
    ["that already failed to start here", {}, { storage: store({ "auger.update.bad": "1.25.0" }) }],
    ["on a TV that cannot say which install this is", {}, { boot: {} }],
] as const) {
    test(`a release ${name} is left to TV-Store without downloading it`, async () => {
        const { files, asked, install } = setUp(release, over);
        assert.equal(await install(), "unavailable");
        assert.deepEqual(asked, [updateUrl("1.25.0", "json")]);
        assert.equal(files.saved.size, 0);
    });
}

const OLDER: Partial<UpdateEnvironment> = { boot: { package: "1.24.0@5", legacy: true } };

test("an older TV downloads only its own bundle, uncompressed, and marks it as such", async () => {
    const { files, storage, asked, install } = setUp({}, OLDER);
    const native = Reflect.get(globalThis, "DecompressionStream") as unknown;
    Reflect.deleteProperty(globalThis, "DecompressionStream");
    try {
        assert.equal(await install(), "ready");
    } finally {
        Reflect.set(globalThis, "DecompressionStream", native);
    }
    assert.deepEqual(asked, [updateUrl("1.25.0", "json"), updateUrl("1.25.0", "legacy.bin")]);
    const folder = "wgt-private/updates/1.25.0";
    assert.deepEqual([...files.saved.keys()].sort(), ["catalog/fr.js", "js/legacy-dom.js", "js/main-legacy.css", "js/main-legacy.js"].map((name) => `${folder}/${name}`));
    assert.equal(files.text(`${folder}/js/main-legacy.js`), "run('é')");
    assert.equal(files.text(`${folder}/js/main-legacy.css`), "@font-face{src:url(\"file:///fonts/Inter-legacy.woff2\")}");
    assert.deepEqual([...storage.map], [["auger.update.ready", "1.25.0 1.24.0@5 legacy"]]);
});

for (const [name, release] of Object.entries({
    "without a copy for it": { manifest: { legacy: undefined } },
    "whose copy was altered": { plain: Buffer.from(JSON.stringify(LEGACY).replace("dom\"", "bad\"")) },
} satisfies Record<string, Release>)) {
    test(`an older TV refuses a release ${name}`, async () => {
        const { files, storage, install } = setUp(release, OLDER);
        assert.equal(await install(), "failed");
        assert.equal(files.saved.size + storage.map.size, 0);
    });
}

test("a TV that cannot save the update never marks it ready and goes to TV-Store", async () => {
    const { files, storage, install } = setUp();
    files.failAfter = 1;
    assert.equal(await install(), "unavailable");
    assert.equal(storage.map.size, 0);
});

test("cancelling stops the download and never marks the update ready", async () => {
    const controller = new AbortController();
    const { storage, install } = setUp();
    assert.equal(await install(controller.signal, () => controller.abort()), "failed");
    assert.equal(storage.map.size, 0);
});

test("older copies go, but the one running now stays until the next update", async () => {
    const { files, install } = setUp({}, { boot: { package: "1.24.0@5", version: "1.24.2" } });
    for (const version of ["1.24.1", "1.24.2"]) files.openFile(`wgt-private/updates/${version}/js/main.js`);
    assert.equal(await install(), "ready");
    assert.deepEqual([...new Set([...files.saved.keys()].map((name) => name.split("/")[2]))].sort(), ["1.24.2", "1.25.0"]);
});

interface Start { readonly saved?: Record<string, string>; readonly version?: string; readonly installed?: number; readonly modern?: boolean; readonly broken?: boolean }

/** Runs the packaged boot.js as a TV would. */
function start({ saved = {}, version = "1.24.0", installed = 5, modern = true, broken = false }: Start) {
    const storage = store(saved);
    const written: string[] = [];
    let onError: ((event: object) => void) | undefined;
    let reloads = 0;
    const window: { augerBoot?: { legacy?: boolean; base?: string; version?: string; package?: string; started?: () => void } } & Record<string, unknown> = {
        addEventListener: (_name: string, listener: (event: object) => void) => { onError = listener; },
        removeEventListener: () => { onError = undefined; },
    };
    runInNewContext(readFileSync(new URL("../../dist/wgt/boot.js", import.meta.url), "utf8"), {
        Object: { hasOwn: () => true }, AbortSignal: { prototype: { throwIfAborted: () => undefined } }, CSS: { supports: () => modern },
        document: { write: (html: string) => written.push(html) },
        localStorage: storage, window, location: { reload: () => { reloads++; } },
        tizen: broken ? {} : { application: { getCurrentApplication: () => ({ appInfo: { version, installDate: new Date(installed) } }) }, filesystem: { toURI: (path: string) => `file:///private/${path}` } },
    });
    return { storage, boot: window.augerBoot ?? {}, scripts: Array.from(written.join("").matchAll(/src="([^"]+)"/g), (match) => match[1]), style: /href="([^"]+)"/.exec(written.join(""))?.[1], fail: (event: object) => onError?.(event), reloads: () => reloads };
}
const READY = { "auger.update.ready": "1.25.0 1.24.0@5" };
const SAVED = ["file:///private/wgt-private/updates/1.25.0/js/main.js"];
const PACKAGED = ["js/main.js"];

test("boot.js runs the saved update, and the app's first screen settles it", () => {
    const tv = start({ saved: READY });
    assert.deepEqual(tv.scripts, SAVED);
    assert.equal(tv.style, "file:///private/wgt-private/updates/1.25.0/js/main.css");
    assert.equal(tv.boot.version, "1.25.0");
    assert.equal(tv.storage.getItem("auger.update.starting"), "1");
    tv.boot.started?.();
    assert.deepEqual([...tv.storage.map], Object.entries(READY));
    tv.fail({ target: {} });
    assert.equal(tv.reloads(), 0, "a later error is the app's own business");
});

for (const [name, over] of [["a newer package", { version: "1.26.0", installed: 9 }], ["an older package", { version: "1.23.0", installed: 9 }], ["the same package again", { installed: 9 }]] as const) {
    test(`installing ${name} replaces a saved update`, () => {
        const tv = start({ saved: READY, ...over });
        assert.deepEqual(tv.scripts, PACKAGED);
        assert.equal(tv.storage.map.size, 0);
    });
}

test("an update that throws while starting goes back to the installed version at once, for good", () => {
    for (const target of [{}, { tagName: "SCRIPT" }, { tagName: "LINK" }]) {
        const tv = start({ saved: READY });
        tv.fail({ target });
        assert.equal(tv.reloads(), 1);
        assert.deepEqual([...tv.storage.map], [["auger.update.bad", "1.25.0"]]);
        assert.deepEqual(start({ saved: Object.fromEntries(tv.storage.map) }).scripts, PACKAGED);
    }
    const picture = start({ saved: READY });
    picture.fail({ target: { tagName: "IMG" } });
    assert.equal(picture.reloads(), 0);
});

test("an update that hangs is given up after three unfinished starts", () => {
    let saved: Record<string, string> = READY;
    for (let count = 1; count <= 3; count++) {
        const tv = start({ saved });
        assert.deepEqual(tv.scripts, SAVED, `start ${count}`);
        saved = Object.fromEntries(tv.storage.map);
    }
    const tv = start({ saved });
    assert.deepEqual(tv.scripts, PACKAGED);
    assert.deepEqual([...tv.storage.map], [["auger.update.bad", "1.25.0"]]);
});

test("boot.js keeps to the package on an older engine, off a TV, and with a damaged marker", () => {
    assert.deepEqual(start({ saved: READY, broken: true }).scripts, PACKAGED);
    assert.deepEqual(start({ saved: { "auger.update.ready": "../../x 1.24.0@5" } }).scripts, PACKAGED);
    assert.deepEqual(start({ saved: OLDER_READY, modern: false, broken: true }).scripts, OLDER_PACKAGED);
});

const OLDER_READY = { "auger.update.ready": "1.25.0 1.24.0@5 legacy" };
const OLDER_PACKAGED = ["js/legacy-dom.js", "js/main-legacy.js"];

test("an older TV runs its saved bundle, and goes back to the packaged one when it breaks", () => {
    const tv = start({ saved: OLDER_READY, modern: false });
    assert.deepEqual(tv.scripts, OLDER_PACKAGED.map((name) => `file:///private/wgt-private/updates/1.25.0/${name}`));
    assert.equal(tv.style, "file:///private/wgt-private/updates/1.25.0/js/main-legacy.css");
    assert.equal(tv.boot.legacy, true);
    tv.fail({ target: { tagName: "SCRIPT" } });
    assert.equal(tv.reloads(), 1);
    const after = start({ saved: Object.fromEntries(tv.storage.map), modern: false });
    assert.deepEqual(after.scripts, OLDER_PACKAGED);
    assert.equal(after.storage.getItem("auger.update.bad"), "1.25.0");
});

test("a TV software update that changes which bundle runs drops the copy saved for the other one", () => {
    for (const [saved, modern, scripts] of [[OLDER_READY, true, PACKAGED], [READY, false, OLDER_PACKAGED]] as const) {
        const tv = start({ saved, modern });
        assert.deepEqual(tv.scripts, scripts);
        assert.equal(tv.storage.map.size, 0, "and it is not held against the release");
    }
});

test("the packed release carries every script, style and language and matches this build", () => {
    const { bin, legacy, payload } = packUpdate();
    const manifest = JSON.parse(payload) as { version: string; shell: string; bytes: number; sha256: string; legacy: { bytes: number; sha256: string } };
    const staged = (name: string): string => readFileSync(new URL(`../../dist/wgt/${name}`, import.meta.url), "utf8");
    assert.equal(manifest.version, /<widget\b[^>]*\bversion="([^"]+)"/.exec(staged("config.xml"))?.[1]);
    assert.equal(manifest.sha256, createHash("sha256").update(bin).digest("hex"));
    assert.equal(manifest.bytes, bin.length);
    assert.deepEqual(manifest.legacy, { bytes: legacy.length, sha256: createHash("sha256").update(legacy).digest("hex") });
    const catalogs = readdirSync(new URL("../../dist/wgt/catalog/", import.meta.url)).map((name) => `catalog/${name}`);
    const contents = (...names: string[]) => Object.fromEntries([...names, ...catalogs].map((name) => [name, staged(name)]));
    assert.deepEqual(JSON.parse(gunzipSync(bin).toString("utf8")), contents("js/main.js", "js/main.css"));
    assert.deepEqual(JSON.parse(legacy.toString("utf8")), contents("js/main-legacy.js", "js/main-legacy.css", "js/legacy-dom.js"));
    assert.ok(legacy.length < 16 * 1024 * 1024);
    assert.ok(bin.length < 4 * 1024 * 1024);
    for (const script of ["js/main.js", "js/main-legacy.js"]) assert.ok(staged(script).includes(`"${manifest.shell}"`), `${script} and its update agree on the shell`);
});

test("signing refuses a key the app would not accept", () => {
    assert.throws(() => signUpdate("{}", other.privateKey), /does not match/);
});

test("only what an update cannot replace changes the shell", () => {
    const root = `${mkdtempSync(join(tmpdir(), "shell-"))}/`;
    try {
        cpSync(fileURLToPath(new URL("../../app/", import.meta.url)), root, { recursive: true });
        const before = updateShell(root);
        const edit = (name: string, change: (text: string) => string): void => writeFileSync(root + name, change(readFileSync(root + name, "utf8")));
        edit("config.xml", (text) => text.replace(/(<widget\b[^>]*\bversion=")[^"]+/, "$19.9.9"));
        edit("THIRD-PARTY-NOTICES.txt", (text) => `${text}more`);
        assert.equal(updateShell(root), before);
        assert.equal(updateShell(), before);
        edit("config.xml", (text) => text.replace("</widget>", "<x/></widget>"));
        const config = updateShell(root);
        assert.notEqual(config, before);
        edit("boot.js", (text) => `${text}\n`);
        assert.notEqual(updateShell(root), config);
    } finally {
        rmSync(root, { recursive: true });
    }
});
