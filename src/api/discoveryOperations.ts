import { decodeCollectionItemsPage, decodeHomeSections, decodePersonalListPage } from "../contracts/v2/catalog.ts";
import {
    type CatalogFiltersRequest, type CatalogQueryRequest,
    decodeAddToCollections, decodeCatalogFilters, decodeCatalogQueryPage, decodeNotInterestedCapability,
    decodeCatalogSearchCapabilities, decodeCollectionCapabilities, decodeCollectionSharing, decodeLibraryCollections, decodeLibrarySection,
    decodePersonalCollection, decodePersonalCollections, type PersonalCollectionDetails,
} from "../contracts/v2/discovery.ts";
import type { RequestSpec } from "./http.ts";

export interface CollectionPageRequest { readonly limit: number; readonly cursor?: string }
function bounded(value: number | undefined, min: number, max: number): void {
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
        throw new RangeError("Discovery request number outside contract bounds");
    }
}
function read<T>(path: `/${string}`, decode: (value: unknown) => T): RequestSpec<T> {
    return { method: "GET", path, retry: "safe", decode };
}
function params(values: { readonly [key: string]: string | number | boolean | undefined }): string {
    const entries = Object.entries(values).filter(([, v]) => v !== undefined);
    return entries.length === 0 ? "" : "?" + entries.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(String(v))).join("&");
}

/** All operations are profile_scoped; callers send through session.call with profileScoped. */
export const discoveryOperations = {
    notInterestedCapability: () => read("/capabilities/not-interested", decodeNotInterestedCapability),
    listPersonalItems: (source: "watchlist" | "favorites" | "not-interested", page: CollectionPageRequest) => {
        bounded(page.limit, 1, 200);
        return read(`/${source}${params({ limit: page.limit, cursor: page.cursor, image_size: "small" })}`, decodePersonalListPage);
    },
    listLibrarySections: (libraryId: string, artwork: Readonly<Record<string, string>> = {}) =>
        read(`/library/${encodeURIComponent(libraryId)}/sections${params({ image_size: "small", ...artwork })}`, decodeHomeSections),
    getLibrarySectionItems: (libraryId: string, sectionId: string) =>
        read(`/library/${encodeURIComponent(libraryId)}/sections/${encodeURIComponent(sectionId)}/items?image_size=small`, decodeLibrarySection),
    getLibraryCollections: (libraryId: string) =>
        read(`/library/${encodeURIComponent(libraryId)}/collections`, decodeLibraryCollections),
    listCollections: () => read("/collections", decodePersonalCollections),
    listAddToCollections: (containsItem?: string) =>
        read(`/collections${params({ contains_item: containsItem })}`, decodeAddToCollections),
    getCollectionCapabilities: () => read("/collections/capabilities", decodeCollectionSharing),
    collectionCapabilities: () => read("/collections/capabilities", decodeCollectionCapabilities),
    addItemToCollection: (collectionId: string, itemId: string): RequestSpec<undefined> => ({
        method: "PUT",
        path: `/collections/${encodeURIComponent(collectionId)}/items/${encodeURIComponent(itemId)}`,
        body: { position: 0 },
        successStatus: 204,
        retry: "never",
        replayAfterRefresh: false,
        decode: () => undefined,
    }),
    removeItemFromCollection: (collectionId: string, itemId: string): RequestSpec<undefined> => ({
        method: "DELETE",
        path: `/collections/${encodeURIComponent(collectionId)}/items/${encodeURIComponent(itemId)}`,
        successStatus: 204,
        retry: "never",
        replayAfterRefresh: false,
        decode: () => undefined,
    }),
    getCollection: (id: string, onEtag: (etag: string | undefined) => void): RequestSpec<PersonalCollectionDetails> => ({
        ...read(`/collections/${encodeURIComponent(id)}`, value => decodePersonalCollection(value, id)), onEtag,
    }),
    setCollectionShared: (id: string, sharedVersion: string, shared: boolean, onEtag: (etag: string | undefined) => void): RequestSpec<PersonalCollectionDetails> => ({
        method: "PATCH", path: `/collections/${encodeURIComponent(id)}`, retry: "never", replayAfterRefresh: false,
        headers: { "If-Match": sharedVersion }, body: { is_shared: shared }, onEtag, decode: value => decodePersonalCollection(value, id),
    }),
    getLibraryCollectionItems: (libraryId: string, collectionId: string, page: CollectionPageRequest) => {
        bounded(page.limit, 1, 200);
        return read(`/library/${encodeURIComponent(libraryId)}/collections/${encodeURIComponent(collectionId)}/items${params({ limit: page.limit, cursor: page.cursor })}`, decodeCollectionItemsPage);
    },
    getCatalogFilters: (request: CatalogFiltersRequest) =>
        read(`/catalog/filters${params(request)}`, decodeCatalogFilters),
    // natural_idempotent: NativeHttp's existing safe-read retry applies to these POSTs too.
    queryCatalogItems: (body: CatalogQueryRequest, artwork: Readonly<Record<string, string>> = {}): RequestSpec<ReturnType<typeof decodeCatalogQueryPage>> => {
        bounded(body.limit, 1, 100);
        bounded(body.seek, 0, 10000000);
        return { method: "POST", path: `/catalog/query${params({ image_size: "small", ...artwork })}`, retry: "safe", body: { ...body }, decode: decodeCatalogQueryPage };
    },
    getCatalogSearchCapabilities: () => read("/catalog/search/capabilities", decodeCatalogSearchCapabilities),
};
