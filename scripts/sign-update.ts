// Signs a packed update with UPDATE_SIGNING_KEY: node scripts/sign-update.ts <folder>
// Uses only Node and this repository, so the job that holds the key installs no packages.
import { createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UPDATE_PUBLIC_KEY } from "../src/updateKey.ts";

export function signUpdate(payload: string, privateKey: string, publicKey = UPDATE_PUBLIC_KEY): string {
    const signature = sign("sha256", Buffer.from(payload), privateKey);
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    if (!verify("sha256", Buffer.from(payload), key, signature)) throw new Error("UPDATE_SIGNING_KEY does not match src/updateKey.ts, so no TV would accept this update");
    return JSON.stringify({ payload, signature: signature.toString("base64") });
}

if (import.meta.main) {
    const folder = process.argv[2], key = process.env["UPDATE_SIGNING_KEY"];
    if (folder === undefined || key === undefined || key === "") throw new Error("Usage: UPDATE_SIGNING_KEY=<PEM> node scripts/sign-update.ts <folder>");
    writeFileSync(join(folder, "Auger-update.json"), signUpdate(readFileSync(join(folder, "payload.json"), "utf8"), key));
}
