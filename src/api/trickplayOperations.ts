import type { RequestSpec } from "./http.ts";
import { decodeTrickplay, type TrickplayManifest } from "../contracts/v2/trickplay.ts";

export const trickplayOperations = {
    watchTrickplay: (contentId: string, fileId: string, origin: string): RequestSpec<TrickplayManifest> => ({
        method: "GET", path: `/watch/${encodeURIComponent(contentId)}/trickplay?file_id=${encodeURIComponent(fileId)}`,
        retry: "safe", decode: (value) => decodeTrickplay(value, fileId, origin),
    }),
};
