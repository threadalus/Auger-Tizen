import { decodeDiscover, decodeMediaRequest, decodeMyRequests, decodeRequestPage, decodeRequestState, decodeRequestsCapability, decodeRequestTitle, type RequestTitle, type SeasonOffer } from "../contracts/v2/requests.ts";
import type { RequestSpec } from "./http.ts";

function get<T>(path: string, decode: (value: unknown) => T): RequestSpec<T> { return { method: "GET", path: `/requests${path}`, retry: "safe", decode }; }
function media(title: Pick<RequestTitle, "mediaType" | "tmdbId">): string {
    if (!["movie", "series"].includes(title.mediaType) || !Number.isSafeInteger(title.tmdbId) || title.tmdbId < 1) throw new RangeError("Invalid request media identity");
    return `${title.mediaType}/${title.tmdbId}`;
}
export const requestOperations = {
    status: () => get("/status", decodeRequestsCapability),
    discover: () => get("/discover", decodeDiscover),
    search: (query: string, page: number) => get(`/search?q=${encodeURIComponent(query)}&media_type=all&page=${page}`, decodeRequestPage),
    detail: (title: Pick<RequestTitle, "mediaType" | "tmdbId">) => get(`/detail/${media(title)}`, decodeRequestTitle),
    mine: (cursor?: string, limit = 24) => get(`/mine?limit=${limit}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`, decodeMyRequests),
    request: (id: string) => get(`/${encodeURIComponent(id)}`, decodeMediaRequest),
    create: (title: RequestTitle | SeasonOffer): RequestSpec<unknown> => {
        if (!("media_type" in title)) media(title);
        const body = "media_type" in title ? title : { media_type: title.mediaType, tmdb_id: title.tmdbId, title: title.title };
        return { method: "POST", path: "/requests", retry: "never", replayAfterRefresh: false, body, decode: decodeMediaRequest };
    },
    cancel: (id: string): RequestSpec<unknown> => ({ method: "POST", path: `/requests/${encodeURIComponent(id)}/cancel`, retry: "never", replayAfterRefresh: false, body: {}, decode: decodeMediaRequest }),
    /** DELETE /requests/{id}: 204 and no body. non_retryable, same as create and cancel. */
    remove: (id: string): RequestSpec<undefined> => ({ method: "DELETE", path: `/requests/${encodeURIComponent(id)}`, retry: "never", replayAfterRefresh: false, decode: () => undefined }),
    follow: (title: RequestTitle, following: boolean): RequestSpec<unknown> => ({ method: following ? "PUT" : "DELETE", path: `/requests/follows/${media(title)}`, retry: "never", replayAfterRefresh: false, decode: following ? decodeRequestState : () => undefined }),
};
