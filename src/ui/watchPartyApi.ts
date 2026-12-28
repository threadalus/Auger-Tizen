// The Watch Party server surface the hub talks to: the playback-feature gate, the API over the active
// session, the failure wording and the new-room id. See watchPartyHub.ts for the session that uses them.

import { operations } from "../api/operations.ts";
import type { RequestSpec } from "../api/http.ts";
import { watchTogetherOperations } from "../api/watchTogetherOperations.ts";
import type { CatalogPage, Episode, HomeSection, ItemDetail, Season } from "../contracts/v2/catalog.ts";
import type { PlaybackCapabilities } from "../contracts/v2/playback.ts";
import {
    type CreatableSelectionMode, type GuestControlPolicy, type MemberState, type NewSuggestion, type Picker, type RoomAccess, type RoomSelection, type SourceFallbackInput, type SuggestionPage,
    roomSocketHandshake, type WatchTogetherCapabilities, watchTogetherSocketSupported,
} from "../contracts/v2/watchTogether.ts";
import type { NativeSession } from "../session/session.ts";
import { errorMessage, errorState } from "./errorState.ts";
import type { RoomSocketApi } from "./watchPartySocket.ts";

/** The playback features Apple requires of a server before it offers a synchronized party. */
const PLAYBACK_FEATURES = ["watch_party_coordinator_v1", "fixed_media_file_v1"] as const;
export const WATCH_PARTY_SOURCE_FALLBACK_FEATURE = "watch_party_source_fallback_v1";
/** Apple's picker reads 40 watchlist items when the server has no picker. */
const WATCHLIST_LIMIT = 40;
/** Apple's picker reads 24 recently added movies and 24 recently added series. */
const RECENT_LIMIT = 24;
/** Apple's TV picker search page size. */
const SEARCH_LIMIT = 48;

/** WatchPartySession.supportsSynchronizedParty: the room gate and socket, plus coordinated fixed-file playback. */
export function supportsSynchronizedParty(room: WatchTogetherCapabilities, playback: PlaybackCapabilities): boolean {
    return watchTogetherSocketSupported(room) && playback.state === "available" && playback.allowed
        && PLAYBACK_FEATURES.every(feature => playback.features.includes(feature));
}

export function supportsWatchPartySourceFallback(playback: PlaybackCapabilities): boolean {
    return playback.state === "available" && playback.allowed && playback.features.includes(WATCH_PARTY_SOURCE_FALLBACK_FEATURE);
}

export interface WatchPartyApi extends RoomSocketApi {
    readonly serverUrl?: string;
    capabilities(signal: AbortSignal): Promise<WatchTogetherCapabilities>;
    playbackCapabilities(signal: AbortSignal): Promise<PlaybackCapabilities>;
    createRoom(roomId: string, mode: CreatableSelectionMode, signal: AbortSignal): Promise<RoomAccess>;
    joinByCode(code: string, signal: AbortSignal): Promise<RoomAccess>;
    joinByToken?(joinToken: string, signal: AbortSignal): Promise<RoomAccess>;
    sourceFallback?(roomId: string, token: string, input: SourceFallbackInput, signal: AbortSignal): Promise<RoomAccess>;
    closeRoom(roomId: string, signal: AbortSignal): Promise<void>;
    stageSelection(roomId: string, selection: RoomSelection, signal: AbortSignal): Promise<RoomAccess>;
    selectItem(roomId: string, selection: RoomSelection, signal: AbortSignal): Promise<RoomAccess>;
    startPlayback(roomId: string, signal: AbortSignal): Promise<RoomAccess>;
    stopPlayback(roomId: string, signal: AbortSignal): Promise<RoomAccess>;
    setSelectionMode(roomId: string, mode: CreatableSelectionMode, signal: AbortSignal): Promise<RoomAccess>;
    setGuestControlPolicy(roomId: string, policy: Exclude<GuestControlPolicy, "unknown">, signal: AbortSignal): Promise<RoomAccess>;
    /** The room as it now stands, read with the room token, to reconcile after a change whose answer was lost. */
    room(roomId: string, token: string, signal: AbortSignal): Promise<RoomAccess>;
    picker(roomId: string, token: string, signal: AbortSignal): Promise<Picker>;
    memberState?(roomId: string, token: string, contentIds: readonly string[], signal: AbortSignal): Promise<MemberState>;
    suggestions(roomId: string, token: string, cursor: string | undefined, signal: AbortSignal): Promise<SuggestionPage>;
    addSuggestion(roomId: string, token: string, suggestion: NewSuggestion, signal: AbortSignal): Promise<string>;
    deleteSuggestion?(roomId: string, token: string, suggestionId: string, signal: AbortSignal): Promise<void>;
    setVote(roomId: string, token: string, suggestionId: string, voted: boolean, signal: AbortSignal): Promise<void>;
    promoteSuggestion(roomId: string, token: string, suggestionId: string, signal: AbortSignal): Promise<RoomAccess>;
    item(contentId: string, signal: AbortSignal): Promise<ItemDetail>;
    seasons(seriesId: string, signal: AbortSignal): Promise<Season[]>;
    episodes(seriesId: string, seasonNumber: number, signal: AbortSignal): Promise<Episode[]>;
    watchlist(signal: AbortSignal): Promise<CatalogPage>;
    homeSections?(signal: AbortSignal): Promise<readonly HomeSection[]>;
    recentCatalog?(type: "movie" | "series", signal: AbortSignal): Promise<CatalogPage>;
    searchCatalog?(query: string, cursor: string | undefined, signal: AbortSignal): Promise<CatalogPage>;
}

export interface WatchPartyArtworkHints {
    readonly item?: Readonly<Record<string, string>>;
    readonly shelves?: Readonly<Record<string, string>>;
}

export type WatchPartyArtworkHintProvider = () => WatchPartyArtworkHints;

export function watchPartyApi(session: Pick<NativeSession, "call" | "http">, artwork: WatchPartyArtworkHintProvider = () => ({})): WatchPartyApi {
    const call = <T>(spec: RequestSpec<T>, signal: AbortSignal): Promise<T> => session.call({ ...spec, profileScoped: true, signal });
    return {
        serverUrl: session.http.base.baseUrl,
        capabilities: signal => call(watchTogetherOperations.capabilities(), signal),
        playbackCapabilities: signal => call(operations.playbackCapabilities(), signal),
        createRoom: (roomId, mode, signal) => call(watchTogetherOperations.createRoom(roomId, mode), signal),
        joinByCode: (code, signal) => call(watchTogetherOperations.joinByCode(code), signal),
        joinByToken: (joinToken, signal) => call(watchTogetherOperations.joinByToken(joinToken), signal),
        sourceFallback: (roomId, token, input, signal) => call(watchTogetherOperations.sourceFallback(roomId, token, input), signal),
        closeRoom: (roomId, signal) => call(watchTogetherOperations.closeRoom(roomId), signal),
        stageSelection: (roomId, selection, signal) => call(watchTogetherOperations.stageSelection(roomId, selection), signal),
        selectItem: (roomId, selection, signal) => call(watchTogetherOperations.selectItem(roomId, selection), signal),
        startPlayback: (roomId, signal) => call(watchTogetherOperations.startPlayback(roomId), signal),
        stopPlayback: (roomId, signal) => call(watchTogetherOperations.stopPlayback(roomId), signal),
        setSelectionMode: (roomId, mode, signal) => call(watchTogetherOperations.setSelectionMode(roomId, mode), signal),
        setGuestControlPolicy: (roomId, policy, signal) => call(watchTogetherOperations.setGuestControlPolicy(roomId, policy), signal),
        room: (roomId, token, signal) => call(watchTogetherOperations.room(roomId, token), signal),
        picker: (roomId, token, signal) => call(watchTogetherOperations.picker(roomId, token), signal),
        memberState: (roomId, token, contentIds, signal) => call(watchTogetherOperations.memberState(roomId, token, contentIds), signal),
        suggestions: (roomId, token, cursor, signal) => call(watchTogetherOperations.suggestions(roomId, token, cursor), signal),
        addSuggestion: (roomId, token, suggestion, signal) => call(watchTogetherOperations.addSuggestion(roomId, token, suggestion), signal),
        deleteSuggestion: (roomId, token, suggestionId, signal) => call(watchTogetherOperations.deleteSuggestion(roomId, token, suggestionId), signal),
        setVote: (roomId, token, suggestionId, voted, signal) => call(watchTogetherOperations.setVote(roomId, token, suggestionId, voted), signal),
        promoteSuggestion: (roomId, token, suggestionId, signal) => call(watchTogetherOperations.promoteSuggestion(roomId, token, suggestionId), signal),
        socketTicket: (roomId, token, signal) => call(watchTogetherOperations.socketTicket(roomId, token), signal),
        socketHandshake: (roomId, ticket) => roomSocketHandshake(session.http.base.apiRoot, roomId, ticket),
        item: (contentId, signal) => call(operations.getCatalogItem(contentId, artwork().item), signal),
        seasons: (seriesId, signal) => call(operations.listSeriesSeasons(seriesId), signal),
        episodes: (seriesId, seasonNumber, signal) => call(operations.listSeasonEpisodes(seriesId, seasonNumber), signal),
        watchlist: signal => call(operations.listPersonalItems("watchlist", { limit: WATCHLIST_LIMIT }), signal),
        homeSections: signal => call(operations.listHomeSections(artwork().shelves), signal),
        recentCatalog: (type, signal) => call(operations.listCatalogItems({ type, limit: RECENT_LIMIT, cursor: undefined, sort: "added_at", order: "desc" }), signal),
        searchCatalog: (query, cursor, signal) => call(operations.listCatalogItems({ q: query, type: "video", limit: SEARCH_LIMIT, cursor }), signal),
    };
}

/** Local refused create/join copy only; never echo server problem detail or title onto the TV. */
export function watchPartyFailureText(error: unknown): string {
    return errorMessage(errorState(error));
}

/** A random version 4 UUID, lower case, as Apple sends for a new room. */
export function uuidV4(fill: (bytes: Uint8Array<ArrayBuffer>) => void = bytes => { crypto.getRandomValues(bytes); }): string {
    const bytes = new Uint8Array(16);
    fill(bytes);
    bytes[6] = (bytes[6] ?? 0) & 0x0f | 0x40;
    bytes[8] = (bytes[8] ?? 0) & 0x3f | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
