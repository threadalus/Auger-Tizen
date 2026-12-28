import { ApiError } from "../api/errors.ts";
import type { MessageKey } from "../i18n/translate.ts";

const messages = {
    advisoryAge: { connection: "settings.advisoryAge.saveConnection", unsupported: "settings.advisoryAge.saveUnsupported", rejected: "settings.advisoryAge.saveRejected" },
    titleArt: { connection: "settings.titleArt.saveConnection", unsupported: "settings.titleArt.saveUnsupported", rejected: "settings.titleArt.saveRejected" },
    themeMusic: { connection: "settings.themeMusic.saveConnection", unsupported: "settings.themeMusic.saveUnsupported", rejected: "settings.themeMusic.saveRejected" },
} as const;

/** SettingsAPIError.from in silo-apple also identifies unknown keys and scopes by the rejected field. */
export function appearanceSaveError(setting: keyof typeof messages, error: unknown): MessageKey {
    const copy = messages[setting];
    if (!(error instanceof ApiError)) return copy.rejected;
    const failure = error.failure;
    if (failure.kind === "network" || failure.kind === "timeout" || failure.kind === "invalid_response") return copy.connection;
    const fields = failure.kind === "problem" && error.status === 422 ? failure.problem.errors : [];
    const unknown = error.problemId === "unknown_setting" || fields.some(field => field.location === "path.key" || field.location === "query.keys");
    const scope = error.problemId === "scope_not_allowed" || fields.some(field => field.location === "query.scope");
    if (error.status === 404 || error.status === 501 || error.problemId === "server_upgrade_required" || unknown || (scope && setting !== "advisoryAge")) return copy.unsupported;
    return copy.rejected;
}
