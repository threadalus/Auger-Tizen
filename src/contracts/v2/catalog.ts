// Decoders for the Silo /api/v2 browse members this client consumes: user libraries, the hidden
// libraries setting, Home sections, catalog pages, item detail, seasons and episodes.
// Handwritten from openapi.json at the commit in ./SOURCE; not generated. Unknown members are
// ignored and unknown item or library types decode to "unknown", so additive changes keep working.

import { decodeThemeSongSet, type ThemeSongSet } from "./themeMusic.ts";
import { translationMembers } from "./descriptionTranslation.ts";
import { boolean, integer, nonEmptyString, object, optionalString, string, WireError } from "./wire.ts";
import { decodeDetailExtras, type DetailExtras } from "./details.ts";
import { decodeAudioTracks, type AudioTrackInfo } from "./playback.ts";
import { compactVersionLabel, savedPositionIsInEdition, versionLabel, type PlaybackVariant } from "./versions.ts";
import { decodeCatalogSubtitles, decodeSubtitlePreferences, type CatalogSubtitleTrack, type SubtitlePreferences } from "./preplaySubtitles.ts";

type WireObject = ReturnType<typeof object>;

function array(obj: WireObject, key: string, path: string): unknown[] {
    const value = obj[key];
    if (!Array.isArray(value)) {
        throw new WireError(`${path}.${key}`, "an array");
    }
    return value;
}

function optionalInteger(obj: WireObject, key: string, path: string): number | undefined {
    return obj[key] === undefined ? undefined : integer(obj, key, path);
}

function optionalNumber(obj: WireObject, key: string, path: string): number | undefined {
    const value = obj[key];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new WireError(`${path}.${key}`, "a number");
    }
    return value;
}

function stringArray(obj: WireObject, key: string, path: string): string[] {
    return array(obj, key, path).map((value, index) => {
        if (typeof value !== "string") {
            throw new WireError(`${path}.${key}[${index}]`, "a string");
        }
        return value;
    });
}

function items<T>(value: unknown, path: string, decode: (entry: unknown, path: string) => T): T[] {
    const obj = object(value, path);
    return array(obj, "items", path).map((entry, index) => decode(entry, `${path}.items[${index}]`));
}

function oneOf<T extends string>(raw: string, known: readonly T[]): T | "unknown" {
    for (const value of known) {
        if (value === raw) {
            return value;
        }
    }
    return "unknown";
}

// --- listUserLibraries ---

const LIBRARY_TYPES = ["movies", "series", "mixed", "music", "audiobooks"] as const;

/** silo-apple SiloMediaType.isAudiobookLibrary: the server's library type is free-form, so these spellings all name audiobooks. */
const AUDIOBOOK_LIBRARY_SPELLINGS = ["audiobook", "audiobooks"];

function libraryType(raw: string): (typeof LIBRARY_TYPES)[number] | "unknown" {
    return AUDIOBOOK_LIBRARY_SPELLINGS.includes(raw.trim().toLowerCase()) ? "audiobooks" : oneOf(raw, LIBRARY_TYPES);
}

export interface UserLibrary {
    readonly id: string;
    readonly name: string;
    /** Supported library kinds; anything new is "unknown". */
    readonly type: (typeof LIBRARY_TYPES)[number] | "unknown";
    readonly sortOrder: number;
}

export function decodeUserLibraries(value: unknown): UserLibrary[] {
    return items(value, "user_libraries", (entry, path) => {
        const obj = object(entry, path);
        return {
            id: string(obj, "id", path),
            name: string(obj, "name", path),
            type: libraryType(string(obj, "type", path)),
            sortOrder: integer(obj, "sort_order", path),
        };
    });
}

// --- listEffectiveSettings: ui.disabled_library_ids ---

export const HIDDEN_LIBRARIES_KEY = "ui.disabled_library_ids";

/** The libraries the profile hid from its own browsing (library-id-list.json: integers ≥ 1). */
export function decodeHiddenLibraries(value: unknown): string[] {
    const path = "effective_settings";
    const setting = items(value, path, (entry, itemPath) => object(entry, itemPath)).find(
        (entry) => entry.key === HIDDEN_LIBRARIES_KEY,
    );
    const ids = setting?.value;
    if (ids === undefined || ids === null) {
        return [];
    }
    if (!Array.isArray(ids)) {
        throw new WireError(`${path}.value`, "an array of library ids");
    }
    return ids.map((id: unknown, index: number) => {
        if (typeof id !== "number" || !Number.isInteger(id)) {
            throw new WireError(`${path}.value[${index}]`, "an integer");
        }
        // UserLibrary.id carries the same integer as an opaque string.
        return String(id);
    });
}

// --- Catalog cards (CatalogItem): listHomeSections, listCatalogItems ---

const CARD_TYPES = ["movie", "series", "season", "episode", "audiobook"] as const;
/** silo-apple SiloMediaType.isAudiobook: the spellings that name an audiobook. */
const AUDIOBOOK_SPELLINGS = ["audiobook", "audiobooks", "book", "books"];

function cardType(raw: string): CardType {
    return AUDIOBOOK_SPELLINGS.includes(raw.trim().toLowerCase()) ? "audiobook" : oneOf(raw, CARD_TYPES);
}

export type CardType = (typeof CARD_TYPES)[number] | "unknown";

export interface Card {
    readonly backdropUrl?: string | undefined;
    readonly backdropThumbhash?: string | undefined;
    readonly overview?: string | undefined;
    readonly runtimeMinutes?: number | undefined;
    readonly durationSeconds?: number | undefined;
    readonly positionSeconds?: number | undefined;
    /** When the viewer's progress last changed; a new value may mean a newly chosen file. */
    readonly progressUpdatedAt?: string | undefined;
    /** On an episode card: the series backdrop, never the episode still. */
    readonly seriesBackdropUrl?: string | undefined;
    readonly contentRating?: string | undefined;
    readonly genres?: readonly string[] | undefined;
    /** Technical badges of the best file (`overlay_summary`). */
    readonly overlay?: CardOverlay | undefined;
    /** `user_state.played`; absent without a profile. */
    readonly played?: boolean | undefined;
    /** The episodes a started, unfinished series or season has left (`user_state.unplayed_count`). */
    readonly episodesLeft?: number | undefined;
    /** `user_state.is_favorite` and `user_state.in_watchlist`; absent without a profile or on an older server. */
    readonly favorite?: boolean | undefined;
    readonly watchlist?: boolean | undefined;
    /** `user_state.not_interested`: the profile marked the movie or series Not interested. Absent on a server that predates the mark, which then cannot be offered. */
    readonly notInterested?: boolean | undefined;
    /** Title logo art (`logo_url`); shown only where the profile's title-art setting allows. */
    readonly logoUrl?: string | undefined;
    /** True when the poster is an episode still. Absent means unknown. */
    readonly posterIsEpisodeStill?: boolean;
    /** The Home hero's meta line for a card that is no title (a collection), already in the shown language; the line shows these joined with a dot. Never on the wire. */
    readonly metaParts?: readonly string[];
    /** The collection card a row-of-collections preview was built from, so the shown hero can be built again when the owner's name arrives. Never on the wire. */
    readonly collection?: SectionCollectionCard;
    /** True when the backdrop is an episode still. Absent means unknown. */
    readonly backdropIsEpisodeStill?: boolean;
    /** Fields the card overlay badges and the marquee rating read. */
    readonly ratingImdb?: number | undefined;
    readonly ratingTmdb?: number | undefined;
    readonly ratingRtCritic?: number | undefined;
    readonly ratingRtAudience?: number | undefined;
    readonly advisoryAge?: number | undefined;
    readonly originalLanguage?: string | undefined;
    readonly studios?: readonly string[] | undefined;
    readonly networks?: readonly string[] | undefined;
    readonly showStatus?: string | undefined;
    /** A calendar date, "2023-05-28": when an ended series last aired. */
    readonly lastAirDate?: string | undefined;
    readonly id: string;
    readonly type: CardType;
    readonly title: string;
    readonly year: number | undefined;
    /** uri-reference: presigned or signed, short-lived; never needs a bearer. */
    readonly posterUrl: string | undefined;
    readonly posterThumbhash?: string | undefined;
    readonly seriesId: string | undefined;
    readonly seriesTitle: string | undefined;
    readonly seasonNumber: number | undefined;
    readonly episodeNumber: number | undefined;
    /** Set while this card's description is missing in the profile's metadata language. */
    readonly pendingTranslationLanguage?: string;
    /** Localized fields an AI translation wrote. `overview` is what the marquee labels. */
    readonly machineTranslatedFields?: readonly string[];
    /** `episode_labels`: "air_date" when the series' numbers are synthetic (a sports league's S2026E296); see `episodeLabel.ts`. */
    readonly episodeLabels?: string;
    /** An episode's air date ("2026-11-20"), which an episode card carries when `episodeLabels` is "air_date". */
    readonly airDate?: string;
}

export interface CardOverlay {
    readonly resolution: string | undefined;
    readonly hdr: string | undefined;
    readonly audio: string | undefined;
    readonly audioChannels?: string | undefined;
    readonly videoCodec?: string | undefined;
    readonly container?: string | undefined;
    readonly aspectRatio?: string | undefined;
    readonly releaseType?: string | undefined;
    readonly edition?: string | undefined;
    readonly multiAudio?: boolean | undefined;
    readonly multiSub?: boolean | undefined;
}

/** The card's Favorites, Watchlist and Not interested state, which Apple's card menu reads from the row (MediaCardPersonalState). */
function listMembership(obj: WireObject, path: string): { favorite?: boolean; watchlist?: boolean; notInterested?: boolean } {
    if (obj.user_state === undefined) return {};
    const state = object(obj.user_state, `${path}.user_state`);
    const favorite = optionalBoolean(state, "is_favorite", `${path}.user_state`);
    const watchlist = optionalBoolean(state, "in_watchlist", `${path}.user_state`);
    const notInterested = optionalBoolean(state, "not_interested", `${path}.user_state`);
    return { ...(favorite === undefined ? {} : { favorite }), ...(watchlist === undefined ? {} : { watchlist }), ...(notInterested === undefined ? {} : { notInterested }) };
}

/**
 * MediaItemUserState.episodesLeft (silo-apple 5780c84 `Networking/Models.swift:108-114`): none on an untouched or
 * finished title, so new shows carry no count. The counts are newer than `SOURCE` (see README).
 */
function episodesLeft(obj: WireObject, path: string): number | undefined {
    if (obj.user_state === undefined) return undefined;
    const state = object(obj.user_state, `${path}.user_state`);
    const watched = optionalInteger(state, "watched_count", `${path}.user_state`) ?? 0;
    const unplayed = optionalInteger(state, "unplayed_count", `${path}.user_state`);
    return state.played === true || watched <= 0 || unplayed === undefined || unplayed <= 0 ? undefined : unplayed;
}

function optionalBoolean(obj: WireObject, key: string, path: string): boolean | undefined {
    return obj[key] === undefined ? undefined : boolean(obj, key, path);
}

export type ItemFlags = Pick<Card, "id" | "played" | "favorite" | "watchlist">;

/** Accessible cards and missing IDs are separate lists. Match by ID, never by position. */
export function decodeEpisodeFlags(value: unknown, ids: readonly string[]): ItemFlags[] {
    const path = "catalog_items_batch";
    const obj = object(value, path);
    const requested = new Set(ids);
    for (const missing of stringArray(obj, "missing_ids", path)) requested.delete(missing);
    const flags: ItemFlags[] = [];
    for (const [index, value] of array(obj, "items", path).entries()) {
        const at = `${path}.items[${index}]`;
        const item = object(value, at);
        const id = string(item, "content_id", at);
        if (item.type !== "episode" || !requested.delete(id) || item.user_state === undefined) continue;
        const state = object(item.user_state, `${at}.user_state`);
        flags.push({ id, played: optionalBoolean(state, "played", at), ...listMembership(item, at) });
    }
    return flags;
}

function decodeCardOverlay(value: unknown, path: string): CardOverlay | undefined {
    if (value === undefined) return undefined;
    const obj = object(value, path);
    const text = (key: string): string | undefined => optionalString(obj, key, path);
    return {
        resolution: text("resolution"), hdr: text("hdr"), audio: text("audio"), audioChannels: text("audio_channels"), videoCodec: text("video_codec"),
        container: text("container"), aspectRatio: text("aspect_ratio"), releaseType: text("release_type"), edition: text("edition"),
        multiAudio: optionalBoolean(obj, "multi_audio", path), multiSub: optionalBoolean(obj, "multi_sub", path),
    };
}

export function decodeCard(value: unknown, path: string): Card {
    const obj = object(value, path);
    return {
        seriesBackdropUrl: optionalString(obj, "series_backdrop_url", path),
        contentRating: optionalString(obj, "content_rating", path),
        genres: obj.genres === undefined ? undefined : stringArray(obj, "genres", path),
        overlay: decodeCardOverlay(obj.overlay_summary, `${path}.overlay_summary`),
        played: obj.user_state === undefined ? undefined : boolean(object(obj.user_state, `${path}.user_state`), "played", `${path}.user_state`),
        episodesLeft: episodesLeft(obj, path),
        ...listMembership(obj, path),
        logoUrl: optionalString(obj, "logo_url", path),
        ratingImdb: optionalNumber(obj, "rating_imdb", path),
        ratingTmdb: optionalNumber(obj, "rating_tmdb", path),
        ratingRtCritic: optionalInteger(obj, "rating_rt_critic", path),
        ratingRtAudience: optionalInteger(obj, "rating_rt_audience", path),
        advisoryAge: optionalInteger(obj, "advisory_age", path),
        originalLanguage: optionalString(obj, "original_language", path),
        studios: obj.studios === undefined ? undefined : stringArray(obj, "studios", path),
        networks: obj.networks === undefined ? undefined : stringArray(obj, "networks", path),
        showStatus: optionalString(obj, "show_status", path),
        lastAirDate: optionalString(obj, "last_air_date", path),
        backdropUrl: optionalString(obj, "backdrop_url", path),
        backdropThumbhash: optionalString(obj, "backdrop_thumbhash", path),
        overview: optionalString(obj, "overview", path),
        runtimeMinutes: optionalInteger(obj, "runtime", path),
        durationSeconds: optionalNumber(obj, "duration_seconds", path),
        positionSeconds: optionalNumber(obj, "position_seconds", path),
        progressUpdatedAt: optionalString(obj, "progress_updated_at", path),
        id: string(obj, "content_id", path),
        type: cardType(string(obj, "type", path)),
        title: string(obj, "title", path),
        year: optionalInteger(obj, "year", path),
        posterUrl: optionalString(obj, "poster_url", path),
        posterThumbhash: optionalString(obj, "poster_thumbhash", path),
        ...(obj.poster_is_episode_still === undefined ? {} : { posterIsEpisodeStill: boolean(obj, "poster_is_episode_still", path) }),
        ...(obj.backdrop_is_episode_still === undefined ? {} : { backdropIsEpisodeStill: boolean(obj, "backdrop_is_episode_still", path) }),
        seriesId: optionalString(obj, "series_id", path),
        seriesTitle: optionalString(obj, "series_title", path),
        seasonNumber: optionalInteger(obj, "season_number", path),
        episodeNumber: optionalInteger(obj, "episode_number", path),
        ...translationMembers(obj, path),
        ...episodeLabelMembers(obj, path),
    };
}

/** `episode_labels` and an episode's `air_date`, present only when the server sends them (silo-apple 5495cdfc). */
function episodeLabelMembers(obj: WireObject, path: string): { readonly episodeLabels?: string; readonly airDate?: string } {
    const labels = optionalString(obj, "episode_labels", path);
    const airDate = optionalString(obj, "air_date", path);
    return { ...(labels === undefined ? {} : { episodeLabels: labels }), ...(airDate === undefined ? {} : { airDate }) };
}

/** getHomeCapabilities: whether Home section reads accept `item_limit`. */
export interface HomeCapabilities {
    readonly state: string;
    /** Advertised maximum. Absent when the server does not offer the parameter. */
    readonly sectionItemLimitMax: number | undefined;
}

export function decodeHomeCapabilities(value: unknown): HomeCapabilities {
    const path = "home_capabilities";
    const obj = object(value, path);
    const max = obj.section_item_limit_max === undefined ? undefined : integer(obj, "section_item_limit_max", path);
    if (max !== undefined && max < 1) throw new WireError(`${path}.section_item_limit_max`, "a positive integer");
    return { state: string(obj, "state", path), sectionItemLimitMax: max };
}

export interface HomeSection {
    readonly featured?: boolean;
    readonly id: string;
    readonly sectionType: string;
    readonly title: string;
    /** Section fields LibraryVideoScope.refill reads; the Home fakes and older servers may omit them. */
    readonly itemLimit?: number | undefined;
    readonly totalCount?: number | undefined;
    readonly isCustom?: boolean | undefined;
    readonly customized?: boolean | undefined;
    /** The catalog key (`home.section.*`) of the server's own title, sent only while `title` is the server's text, never an admin's rename. */
    readonly titleKey?: string | undefined;
    /** The values that key's placeholders take (`{"library": "Movies"}`). */
    readonly titleArgs?: Readonly<Record<string, string>> | undefined;
    readonly items: readonly Card[];
    /** The cards of a row of collections (`section_type` `collection_posters`), in the row's order; every other row has none. Older fakes may omit it. */
    readonly collections?: readonly SectionCollectionCard[] | undefined;
    /** The one library the row's filter names, when the viewer can open it; its titles open in that library, as a library page's do (silo-apple ResolvedSection.libraryId). */
    readonly libraryId?: string | undefined;
}

/** The section type of a row whose cards are collections rather than titles. */
export const COLLECTION_POSTERS = "collection_posters";

/** One card of a row of collections: a collection the viewer can see, which the card opens (silo-apple SectionCollectionCard). */
export interface SectionCollectionCard {
    readonly id: string;
    /** `library`: a server collection, opened in `libraryId`. `user`: a personal collection, made by `creatorProfileId`. */
    readonly source: "library" | "user";
    readonly title: string;
    /** The assigned poster, else the viewer's collage of the titles; absent when it has neither. */
    readonly posterUrl: string | undefined;
    readonly posterThumbhash: string | undefined;
    /** A server collection's wide backdrop for the hero while the card is focused; absent for a personal one and from older servers. */
    readonly backdropUrl: string | undefined;
    readonly backdropThumbhash: string | undefined;
    readonly itemCount: number;
    readonly libraryId: string | undefined;
    readonly creatorProfileId: string | undefined;
}

/** A row of collections: it has no titles, so it has no full page and is never the hero. */
export function holdsCollections(section: Pick<HomeSection, "sectionType" | "collections">): boolean {
    return section.sectionType === COLLECTION_POSTERS || (section.collections?.length ?? 0) > 0;
}

/** Whether the row has anything to show; every page leaves out a row without cards. */
export function hasCards(section: Pick<HomeSection, "sectionType" | "collections" | "items">): boolean {
    return holdsCollections(section) ? (section.collections?.length ?? 0) > 0 : section.items.length > 0;
}

function nonEmpty(value: unknown): string | undefined {
    return typeof value === "string" && value !== "" ? value : undefined;
}

/** Undefined for a card that cannot be opened (an unknown source, or a server collection with no library), as Apple leaves it out. */
function decodeCollectionCard(value: unknown, path: string): SectionCollectionCard | undefined {
    try {
        const obj = object(value, path);
        const source = string(obj, "source", path);
        if (source !== "library" && source !== "user") return undefined;
        // The API sends the library id as a string; an integer is read as the same id.
        const libraryId = typeof obj.library_id === "number" && Number.isInteger(obj.library_id) ? String(obj.library_id) : nonEmpty(obj.library_id);
        if (source === "library" && libraryId === undefined) return undefined;
        return {
            id: string(obj, "id", path),
            source,
            title: string(obj, "title", path),
            posterUrl: nonEmpty(obj.poster_url),
            posterThumbhash: nonEmpty(obj.poster_thumbhash),
            // Optional extras: a malformed backdrop leaves the card without one rather than dropping it.
            backdropUrl: nonEmpty(obj.backdrop_url),
            backdropThumbhash: nonEmpty(obj.backdrop_thumbhash),
            itemCount: obj.item_count === undefined ? 0 : integer(obj, "item_count", path),
            libraryId: source === "library" ? libraryId : undefined,
            creatorProfileId: source === "user" ? nonEmpty(obj.creator_profile_id) : undefined,
        };
    } catch (error) {
        if (error instanceof WireError) return undefined;
        throw error;
    }
}

function decodeCollectionCards(value: unknown, path: string): SectionCollectionCard[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry, index) => decodeCollectionCard(entry, `${path}[${index}]`) ?? []);
}

/** listCatalogItemCollections (silo-apple CatalogItemCollections): the collections holding a movie or series. */
export interface CatalogItemCollections {
    /** Server collections first, then personal ones. */
    readonly cards: readonly SectionCollectionCard[];
    /** Up to six of the collection's other titles, filled only when `cards` holds exactly one. */
    readonly preview: readonly Card[];
}

/** One card or title the app cannot open drops out, not the row. */
export function decodeCatalogItemCollections(value: unknown): CatalogItemCollections {
    const path = "catalog_item_collections";
    const obj = object(value, path);
    const preview = obj.preview_items != null ? array(obj, "preview_items", path).flatMap((entry, index) => {
        try {
            return [decodeCard(entry, `${path}.preview_items[${index}]`)];
        } catch (error) {
            if (error instanceof WireError) return [];
            throw error;
        }
    }) : [];
    return { cards: decodeCollectionCards(array(obj, "items", path), `${path}.items`), preview };
}

/** Optional extras: a malformed key or argument map shows `title` rather than failing the row, as Apple's decoder does. */
export function titleArguments(value: unknown): Record<string, string> | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const entries = Object.entries(value);
    return entries.every(([, argument]) => typeof argument === "string") ? Object.fromEntries(entries) as Record<string, string> : undefined;
}

/** The API sends the id as a string; an integer is the same id. A malformed or non-positive one opens the row without a library rather than failing Home. */
function libraryOf(value: unknown): { readonly libraryId?: string } {
    const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
    return typeof id === "string" && /^[1-9]\d*$/.test(id) ? { libraryId: id } : {};
}

export function decodeHomeSections(value: unknown): HomeSection[] {
    const path = "home_sections";
    const obj = object(value, path);
    return array(obj, "sections", path).map((entry, index) => {
        const sectionPath = `${path}.sections[${index}]`;
        const section = object(entry, sectionPath);
        const sectionType = string(section, "section_type", sectionPath);
        const collections = decodeCollectionCards(section.collections, `${sectionPath}.collections`);
        return {
            // A row of collections has no title to feature.
            featured: section.featured === undefined ? false : boolean(section, "featured", sectionPath) && !holdsCollections({ sectionType, collections }),
            id: string(section, "id", sectionPath),
            sectionType,
            title: string(section, "title", sectionPath),
            itemLimit: section.item_limit == null ? undefined : integer(section, "item_limit", sectionPath),
            totalCount: section.total_count == null ? undefined : integer(section, "total_count", sectionPath),
            isCustom: section.is_custom == null ? undefined : boolean(section, "is_custom", sectionPath),
            customized: section.customized == null ? undefined : boolean(section, "customized", sectionPath),
            titleKey: typeof section.title_key === "string" ? section.title_key : undefined,
            titleArgs: titleArguments(section.title_args),
            items: array(section, "items", sectionPath).map((card, cardIndex) => decodeCard(card, `${sectionPath}.items[${cardIndex}]`)),
            collections,
            ...libraryOf(section.library_id),
        };
    });
}

export interface CatalogPage {
    readonly items: readonly Card[];
    /** Absent on the last page. */
    readonly nextCursor: string | undefined;
    /** Items in the whole result; an estimate unless `totalExact`. */
    readonly total: number | undefined;
    readonly totalExact: boolean;
}

export function decodeCatalogCollection(value: unknown): { readonly items: readonly Card[] } {
    return { items: items(value, "catalog_collection", decodeCard) };
}

export function decodeCatalogPage(value: unknown): CatalogPage {
    return decodePage(value, false);
}

/** Collection paging does not promise catalog totals. */
export function decodeCollectionItemsPage(value: unknown): CatalogPage {
    return decodePage(value, true);
}

function decodePage(value: unknown, optionalTotals: boolean): CatalogPage {
    const path = "catalog_page";
    const obj = object(value, path);
    const page = obj.page === undefined ? undefined : object(obj.page, `${path}.page`);
    const hasMore = page === undefined ? false : boolean(page, "has_more", `${path}.page`);
    const nextCursor = page !== undefined && hasMore ? string(page, "next_cursor", `${path}.page`) : undefined;
    if (nextCursor === "") throw new WireError(`${path}.page.next_cursor`, "a nonempty continuation");
    return {
        items: array(obj, "items", path).map((entry, index) => decodeCard(entry, `${path}.items[${index}]`)),
        nextCursor,
        total: optionalTotals ? optionalInteger(obj, "total", path) : integer(obj, "total", path),
        totalExact: optionalTotals ? optionalBoolean(obj, "total_exact", path) ?? false : boolean(obj, "total_exact", path),
    };
}

/** Saved-list envelopes carry opaque pagination without catalog query totals. */
export function decodePersonalListPage(value: unknown): CatalogPage {
    const path = "personal_list";
    const obj = object(value, path);
    const page = object(obj.page, `${path}.page`);
    const more = boolean(page, "has_more", `${path}.page`);
    const nextCursor = more ? string(page, "next_cursor", `${path}.page`) : undefined;
    if (nextCursor === "") throw new WireError(`${path}.page.next_cursor`, "a nonempty continuation");
    const cards = array(obj, "items", path).map((item, index) => decodeCard(item, `${path}.items[${index}]`));
    return { items: cards, nextCursor, total: cards.length, totalExact: false };
}

// --- getCatalogItem ---

export interface PlayableFile {
    readonly detailLabel?: string;
    readonly effectiveAudioTrackIndex?: number | undefined;
    readonly subtitles?: readonly CatalogSubtitleTrack[];
    readonly effectiveSubtitle?: SubtitlePreferences;
    readonly audio?: readonly AudioTrackInfo[];
    /** Metadata omitted from labels must still invalidate an ordinal picked from an older inventory. */
    readonly audioMetadata?: string;
    readonly label?: string;
    /** Resolution and dynamic range only, for the Version summary. */
    readonly compactLabel?: string;
    readonly resolution?: string;
    /** The cut (`edition_key`); absent names the unnamed one. */
    readonly editionKey?: string;
    /** Display label of the cut (`edition_raw`). */
    readonly editionRaw?: string;
    readonly presentationPartIndex?: number;
    readonly fileId: string;
    /** Seconds; 0 when the server does not know. */
    readonly durationSeconds: number;
}

export interface WatchState {
    readonly played: boolean;
    /** Present only when the wire object includes `is_in_progress`. */
    readonly isInProgress?: boolean;
    readonly positionSeconds: number | undefined;
    readonly lastFileId: string | undefined;
    /** The cut last played; "" names the unnamed one. */
    readonly lastEditionKey?: string;
}

export interface ItemDetail {
    readonly advisoryAge?: number | undefined;
    readonly advisorySource?: string | undefined;
    readonly airDate?: string | undefined;
    /** `episode_labels` on a series, season or episode: "air_date" names its episodes by air date (silo-apple 5495cdfc). */
    readonly episodeLabels?: string;
    readonly extras?: readonly LocalExtra[];
    /** Remote provider videos. Absent on the wire decodes as an empty list. */
    readonly videos: readonly ItemVideo[];
    readonly played: boolean | undefined;
    readonly favorite?: boolean | undefined;
    readonly watchlist?: boolean | undefined;
    readonly notInterested?: boolean | undefined;
    /** The active profile's own rating, 1 to 10 (stars times two); absent when unrated. */
    readonly userRating?: number | undefined;
    readonly extra?: DetailExtras;
    readonly id: string;
    readonly type: CardType;
    readonly title: string;
    readonly overview: string | undefined;
    readonly tagline: string | undefined;
    readonly year: number | undefined;
    readonly runtimeMinutes: number | undefined;
    readonly contentRating: string | undefined;
    readonly genres: readonly string[];
    readonly posterUrl: string | undefined;
    readonly posterIsEpisodeStill?: boolean;
    readonly backdropUrl: string | undefined;
    readonly backdropThumbhash?: string | undefined;
    readonly backdropIsEpisodeStill?: boolean;
    readonly seriesBackdropUrl?: string | undefined;
    readonly durationSeconds: number | undefined;
    readonly seriesId: string | undefined;
    readonly seriesTitle: string | undefined;
    readonly seasonNumber: number | undefined;
    readonly episodeNumber: number | undefined;
    /** Series or season: the episode to play next. */
    readonly playContentId: string | undefined;
    readonly versions: readonly PlayableFile[];
    /** The server's watch choices (`playback_variants`), whose order is the order of cuts. */
    readonly playbackVariants?: readonly PlaybackVariant[];
    readonly watch: WatchState | undefined;
    readonly pendingTranslationLanguage?: string;
    readonly machineTranslatedFields?: readonly string[];
    /** The server-resolved local theme songs; absent when the item has none or the optional lookup failed. */
    readonly themes?: ThemeSongSet;
}

export interface LocalExtra {
    readonly contentId: string;
    readonly fileId: string | undefined;
    readonly kind: string;
    readonly title: string | undefined;
    readonly durationSeconds: number | undefined;
    readonly stillUrl: string | undefined;
}

/** Remote provider video (`ItemVideoInfo`). `site` + `siteKey` identify the clip. */
export interface ItemVideo {
    readonly isOfficial: boolean;
    readonly kind: string;
    readonly language: string | undefined;
    readonly name: string | undefined;
    readonly site: string;
    readonly siteKey: string;
}

function decodeVideos(obj: WireObject): ItemVideo[] {
    if (obj.videos === undefined) return [];
    return array(obj, "videos", "item_detail").map((entry, index) => {
        const path = `item_detail.videos[${index}]`, video = object(entry, path);
        // OpenAPI requires is_official. Apple still defaults a missing flag so one
        // omitted boolean cannot reject the whole detail (ItemVideo.init).
        return {
            isOfficial: video.is_official === undefined ? false : boolean(video, "is_official", path),
            kind: string(video, "kind", path),
            language: optionalString(video, "language", path),
            name: optionalString(video, "name", path),
            site: string(video, "site", path),
            siteKey: string(video, "site_key", path),
        };
    });
}

function decodeExtras(obj: WireObject): LocalExtra[] {
    if (obj.extras === undefined) return [];
    return array(obj, "extras", "item_detail").map((entry, index) => {
        const path = `item_detail.extras[${index}]`, extra = object(entry, path);
        const fileId = optionalInteger(extra, "file_id", path);
        if (fileId !== undefined && (!Number.isSafeInteger(fileId) || fileId <= 0)) throw new WireError(`${path}.file_id`, "a positive safe integer");
        return { contentId: nonEmptyString(extra, "content_id", path), fileId: fileId === undefined ? undefined : String(fileId), kind: string(extra, "kind", path), title: optionalString(extra, "title", path), durationSeconds: optionalInteger(extra, "duration_seconds", path), stillUrl: optionalString(extra, "still_url", path) };
    });
}

function decodeWatch(value: unknown, path: string): WatchState | undefined {
    if (value === undefined) {
        return undefined;
    }
    const obj = object(value, path);
    return {
        played: boolean(obj, "played", path),
        ...(obj.is_in_progress === undefined ? {} : { isInProgress: boolean(obj, "is_in_progress", path) }),
        positionSeconds: optionalNumber(obj, "position_seconds", path),
        lastFileId: optionalString(obj, "last_file_id", path),
        ...(obj.last_edition_key === undefined ? {} : { lastEditionKey: string(obj, "last_edition_key", path) }),
    };
}

function decodePlaybackVariants(obj: WireObject, path: string): { playbackVariants?: PlaybackVariant[] } {
    if (obj.playback_variants === undefined) return {};
    return { playbackVariants: array(obj, "playback_variants", path).map((entry, index) => {
        const variantPath = `${path}.playback_variants[${index}]`;
        const variant = object(entry, variantPath);
        const rawParts = variant.parts === undefined ? [] : array(variant, "parts", variantPath);
        const parts = rawParts.map((part, partIndex) => {
            const partPath = `${variantPath}.parts[${partIndex}]`;
            const partObj = object(part, partPath);
            const rawVersions = partObj.versions === undefined ? [] : array(partObj, "versions", partPath);
            return { index: integer(partObj, "part_index", partPath), fileIds: rawVersions.map((file, fileIndex) => string(object(file, `${partPath}.versions[${fileIndex}]`), "file_id", `${partPath}.versions[${fileIndex}]`)) };
        });
        const editionRaw = optionalString(variant, "edition_raw", variantPath);
        return {
            editionKey: optionalString(variant, "edition_key", variantPath),
            ...(editionRaw === undefined ? {} : { editionRaw }),
            fileIds: parts.sort((a, b) => a.index - b.index).flatMap(part => part.fileIds),
            ...(path === "watch_detail" && (parts.length > 1 || (optionalInteger(variant, "part_count", variantPath) ?? 1) > 1) ? { multipart: true } : {}),
        };
    }) };
}

function userRating(obj: WireObject, path: string): number {
    const rating = integer(obj, "user_rating", path);
    if (rating < 1 || rating > 10) throw new WireError(`${path}.user_rating`, "an integer from 1 to 10");
    return rating;
}

export function decodeItemDetail(value: unknown): ItemDetail {
    const path = "item_detail";
    const obj = object(value, path);
    const watch = decodeWatch(obj.user_data, `${path}.user_data`);
    const themes = decodeThemeSongSet(obj.themes);
    return {
        advisoryAge: optionalInteger(obj, "advisory_age", path),
        advisorySource: optionalString(obj, "advisory_source", path),
        played: obj.user_state === undefined ? watch?.played : boolean(object(obj.user_state, `${path}.user_state`), "played", `${path}.user_state`),
        ...listMembership(obj, path),
        ...(obj.user_rating === undefined ? {} : { userRating: userRating(obj, path) }),
        extra: decodeDetailExtras(value),
        extras: decodeExtras(obj),
        videos: decodeVideos(obj),
        airDate: optionalString(obj, "air_date", path),
        ...(obj.episode_labels === undefined ? {} : { episodeLabels: string(obj, "episode_labels", path) }),
        id: string(obj, "content_id", path),
        type: cardType(string(obj, "type", path)),
        title: string(obj, "title", path),
        overview: optionalString(obj, "overview", path),
        tagline: optionalString(obj, "tagline", path),
        year: optionalInteger(obj, "year", path),
        runtimeMinutes: optionalInteger(obj, "runtime", path),
        contentRating: optionalString(obj, "content_rating", path),
        genres: stringArray(obj, "genres", path),
        posterUrl: optionalString(obj, "poster_url", path),
        ...(obj.poster_is_episode_still === undefined ? {} : { posterIsEpisodeStill: boolean(obj, "poster_is_episode_still", path) }),
        backdropUrl: optionalString(obj, "backdrop_url", path),
        backdropThumbhash: optionalString(obj, "backdrop_thumbhash", path),
        ...(obj.backdrop_is_episode_still === undefined ? {} : { backdropIsEpisodeStill: boolean(obj, "backdrop_is_episode_still", path) }),
        ...(nonEmpty(obj.series_backdrop_url) === undefined ? {} : { seriesBackdropUrl: nonEmpty(obj.series_backdrop_url) }),
        durationSeconds: optionalNumber(obj, "duration_seconds", path),
        seriesId: optionalString(obj, "series_id", path),
        seriesTitle: optionalString(obj, "series_title", path),
        seasonNumber: optionalInteger(obj, "season_number", path),
        episodeNumber: optionalInteger(obj, "episode_number", path),
        playContentId: optionalString(obj, "play_content_id", path),
        versions: array(obj, "versions", path).map((entry, index) => {
            const versionPath = `${path}.versions[${index}]`;
            const version = object(entry, versionPath);
            const codec = optionalString(version, "codec_video", versionPath)?.toLowerCase();
            const normalizedCodec = codec === undefined ? undefined : /hevc|h265/.test(codec) ? "HEVC" : /avc|h264/.test(codec) ? "H.264" : codec.toUpperCase();
            const size = optionalInteger(version, "file_size", versionPath);
            const sizeLabel = size === undefined ? undefined : size >= 1_000_000_000 ? `${Number((size / 1_000_000_000).toFixed(2))} GB` : `${Number((size / 1_000_000).toFixed(1))} MB`;
            const detailLabel = [normalizedCodec, optionalString(version, "container", versionPath)?.toUpperCase(), sizeLabel].filter(Boolean).join(" · ");
            const format = { resolution: optionalString(version, "resolution", versionPath), codecVideo: optionalString(version, "codec_video", versionPath), codecAudio: optionalString(version, "codec_audio", versionPath), hdr: version.hdr === undefined ? undefined : boolean(version, "hdr", versionPath), dolbyVision: firstDolbyVision(version, versionPath) };
            const label = versionLabel(format);
            const compactLabel = compactVersionLabel(format);
            const editionKey = optionalString(version, "edition_key", versionPath);
            const editionRaw = optionalString(version, "edition_raw", versionPath);
            const presentationPartIndex = optionalInteger(version, "presentation_part_index", versionPath);
            return { ...(editionKey === undefined ? {} : { editionKey }), ...(editionRaw === undefined ? {} : { editionRaw }), ...(presentationPartIndex === undefined ? {} : { presentationPartIndex }), detailLabel, ...([obj.effective_subtitle_mode, obj.effective_subtitle_language, obj.effective_subtitle_fallback_language, obj.effective_show_forced_subtitles, obj.effective_subtitle_track_signature].every(field => field === undefined) ? {} : { effectiveSubtitle: decodeSubtitlePreferences(obj, string(obj, "content_id", path), string(version, "file_id", versionPath), undefined) }), fileId: string(version, "file_id", versionPath), effectiveAudioTrackIndex: optionalInteger(version, "effective_audio_track_index", versionPath), durationSeconds: integer(version, "duration", versionPath), audio: decodeAudioTracks(version, versionPath), ...(version.subtitle_tracks === undefined ? {} : { subtitles: decodeCatalogSubtitles(version, versionPath) }), ...(version.audio_tracks === undefined ? {} : { audioMetadata: JSON.stringify(version.audio_tracks) }), ...(label === "" ? {} : { label }), ...(compactLabel === "" ? {} : { compactLabel }), ...(format.resolution === undefined ? {} : { resolution: format.resolution }) };
        }),
        ...decodePlaybackVariants(obj, path),
        watch,
        ...(themes === undefined ? {} : { themes }),
        ...translationMembers(obj, path),
    };
}

/** A fresh watch answer must name the captured item and file before it can replace cached progress. */
export function decodeResumePosition(value: unknown, contentId: string, fileId: string): { position: number | undefined; duration: number } {
    const path = "watch";
    const obj = object(value, path);
    if (string(obj, "content_id", path) !== contentId || !["movie", "episode"].includes(string(obj, "type", path))) throw new WireError(path, "the requested movie or episode");
    const versions = array(obj, "versions", path).map((entry, index) => {
        const versionPath = `${path}.versions[${index}]`;
        const item = object(entry, versionPath);
        return {
            raw: item,
            fileId: string(item, "file_id", versionPath),
            editionKey: optionalString(item, "edition_key", versionPath),
        };
    });
    const file = versions.find((entry) => entry.fileId === fileId);
    if (file === undefined) throw new WireError(`${path}.versions`, "the requested file");
    const watch = decodeWatch(obj.user_data, `${path}.user_data`);
    const { playbackVariants } = decodePlaybackVariants(obj, path);
    const sameCut = savedPositionIsInEdition(file, versions, watch?.lastFileId, watch?.lastEditionKey, playbackVariants);
    const position = sameCut ? watch?.positionSeconds : undefined;
    const duration = integer(file.raw, "duration_seconds", `${path}.versions`);
    if ((position !== undefined && (position < 0 || position > 31536000)) || duration < 0) throw new WireError(path, "nonnegative source seconds");
    return { position, duration };
}

// --- listSeriesSeasons ---

export interface Season {
    readonly userData?: { readonly played: boolean; readonly watchedCount: number; readonly inProgressCount: number };
    readonly isSpecials?: boolean;
    readonly id: string;
    readonly seasonNumber: number;
    readonly title: string;
    readonly episodeCount: number;
    readonly posterUrl: string | undefined;
    readonly pendingTranslationLanguage?: string;
    readonly machineTranslatedFields?: readonly string[];
}

export function decodeSeasons(value: unknown): Season[] {
    return items(value, "seasons", (entry, path) => {
        const obj = object(entry, path);
        const user = obj.user_data === undefined ? undefined : object(obj.user_data, `${path}.user_data`);
        return {
            ...(user === undefined ? {} : { userData: { played: user.played === undefined ? false : boolean(user, "played", path), watchedCount: optionalInteger(user, "watched_count", path) ?? 0, inProgressCount: optionalInteger(user, "in_progress_count", path) ?? 0 } }),
            isSpecials: obj.is_specials === undefined ? false : boolean(obj, "is_specials", path),
            id: string(obj, "content_id", path),
            seasonNumber: integer(obj, "season_number", path),
            title: string(obj, "title", path),
            episodeCount: integer(obj, "episode_count", path),
            posterUrl: optionalString(obj, "poster_url", path),
            ...translationMembers(obj, path),
        };
    });
}

// --- listUnavailableSeasons ---

export interface UnavailableEpisodesSupport {
    readonly episodes: boolean;
    readonly seasons: boolean;
}

export function decodeUnavailableEpisodesSupport(value: unknown): UnavailableEpisodesSupport {
    const path = "unavailable_episodes";
    const obj = object(value, path);
    const episodes = string(obj, "state", path) === "available" && optionalBoolean(obj, "allowed", path) !== false;
    return { episodes, seasons: episodes && optionalBoolean(obj, "unavailable_seasons", path) === true };
}

export interface UnavailableSeason {
    readonly id: string;
    readonly seasonNumber: number;
    readonly state: "missing" | "upcoming" | "unknown";
    readonly firstAirDate: string | undefined;
    readonly posterUrl: string | undefined;
    readonly airedEpisodeCount: number;
}

export function decodeUnavailableSeasons(value: unknown): UnavailableSeason[] {
    return items(value, "unavailable_seasons", (entry, path) => {
        const obj = object(entry, path);
        return {
            id: nonEmptyString(obj, "content_id", path),
            seasonNumber: integer(obj, "season_number", path),
            state: oneOf(string(obj, "state", path), ["missing", "upcoming"]),
            firstAirDate: optionalString(obj, "first_air_date", path),
            posterUrl: optionalString(obj, "poster_url", path),
            airedEpisodeCount: optionalInteger(obj, "aired_episode_count", path) ?? 0,
        };
    });
}

// --- listSeasonEpisodes ---

export interface Episode {
    /** Present only when episode `user_data` includes `position_seconds`. */
    readonly positionSeconds?: number | undefined;
    readonly durationSeconds?: number | undefined;
    readonly inProgress?: boolean;
    readonly airDate?: string | undefined;
    readonly overview?: string | undefined;
    readonly ratings?: DetailExtras["ratings"];
    readonly files?: readonly { readonly fileId: string; readonly unreadable: boolean }[];
    readonly id: string;
    readonly seasonNumber: number;
    readonly episodeNumber: number;
    readonly title: string;
    readonly runtimeMinutes: number;
    readonly stillUrl: string | undefined;
    readonly stillThumbhash?: string;
    /** True when `stillUrl` is an episode still. Absent means unknown. */
    readonly stillIsEpisodeStill?: boolean;
    readonly played: boolean;
    /** Present only when episode `user_data` includes `is_in_progress`. */
    readonly isInProgress?: boolean;
    readonly pendingTranslationLanguage?: string;
    readonly machineTranslatedFields?: readonly string[];
    /** The last episode this row's video plays when it holds several (a multi-episode file, S01E04-E05); absent for one episode. */
    readonly episodeNumberEnd?: number;
    /** The later episodes the row's video also plays, in order; the season list leaves them out as rows of their own. */
    readonly spannedEpisodes?: readonly SpannedEpisode[];
}

/** silo-apple 45978a13 `SpannedEpisode`: a later episode a multi-episode row's video plays. */
export interface SpannedEpisode {
    readonly id: string;
    readonly episodeNumber: number;
    readonly title: string;
    readonly overview?: string;
    readonly pendingTranslationLanguage?: string;
    readonly machineTranslatedFields?: readonly string[];
}

/** `episode_number_end` and `spanned_episodes` (silo-server ff0effd07a), present only for a multi-episode row. */
function episodeRangeMembers(obj: WireObject, path: string): { readonly episodeNumberEnd?: number; readonly spannedEpisodes?: readonly SpannedEpisode[] } {
    const end = optionalInteger(obj, "episode_number_end", path);
    const spanned = obj.spanned_episodes === undefined ? undefined : array(obj, "spanned_episodes", path).map((entry, index): SpannedEpisode => {
        const partPath = `${path}.spanned_episodes[${index}]`;
        const part = object(entry, partPath);
        const overview = optionalString(part, "overview", partPath);
        const translation = translationMembers(part, partPath);
        return {
            id: nonEmptyString(part, "content_id", partPath),
            episodeNumber: integer(part, "episode_number", partPath),
            title: string(part, "title", partPath),
            ...(overview === undefined ? {} : { overview }),
            ...translation,
        };
    });
    return { ...(end === undefined ? {} : { episodeNumberEnd: end }), ...(spanned === undefined || spanned.length === 0 ? {} : { spannedEpisodes: spanned }) };
}

export function decodeEpisodes(value: unknown): Episode[] {
    return items(value, "episodes", (entry, path) => {
        const obj = object(entry, path);
        const watch = decodeWatch(obj.user_data, `${path}.user_data`);
        const user = obj.user_data === undefined ? undefined : object(obj.user_data, `${path}.user_data`);
        const inProgress = user?.is_in_progress === undefined ? false : boolean(user, "is_in_progress", `${path}.user_data`);
        return {
            ...(inProgress ? { inProgress: true } : {}),
            ...(user === undefined ? {} : {
                positionSeconds: watch?.positionSeconds,
                durationSeconds: optionalNumber(user, "duration_seconds", `${path}.user_data`),
            }),
            airDate: optionalString(obj, "air_date", path),
            overview: optionalString(obj, "overview", path),
            ratings: decodeDetailExtras(obj).ratings,
            files: (obj.files === undefined ? [] : array(obj, "files", path)).map((entry, index) => {
                const filePath = `${path}.files[${index}]`;
                const file = object(entry, filePath);
                return { fileId: nonEmptyString(file, "file_id", filePath), unreadable: file.unreadable === undefined ? false : boolean(file, "unreadable", filePath) };
            }),
            id: string(obj, "content_id", path),
            seasonNumber: integer(obj, "season_number", path),
            episodeNumber: integer(obj, "episode_number", path),
            title: string(obj, "title", path),
            runtimeMinutes: integer(obj, "runtime", path),
            stillUrl: optionalString(obj, "still_url", path),
            ...(typeof obj.still_thumbhash === "string" ? { stillThumbhash: obj.still_thumbhash } : {}),
            ...(obj.still_is_episode_still === undefined ? {} : { stillIsEpisodeStill: boolean(obj, "still_is_episode_still", path) }),
            played: watch?.played ?? false,
            ...(watch?.isInProgress === undefined ? {} : { isInProgress: watch.isInProgress }),
            ...translationMembers(obj, path),
            ...episodeRangeMembers(obj, path),
        };
    });
}

/** The watch endpoint uses seconds, unlike catalog version `duration` and episode runtime. */
export interface WatchDetail {
    readonly id: string;
    readonly type: string;
    readonly title: string;
    readonly seriesId: string | undefined;
    readonly seasonNumber: number | undefined;
    readonly episodeNumber: number | undefined;
    /** The series' `episode_labels` and the episode's `air_date` (sent when the labels are "air_date"). */
    readonly episodeLabels?: string;
    readonly airDate?: string;
    readonly watch: WatchState | undefined;
    readonly playbackVariants?: readonly PlaybackVariant[];
    readonly versions: readonly {
        readonly fileId: string;
        readonly durationSeconds: number;
        readonly multiEpisodeStart: number | undefined;
        readonly multiEpisodeEnd: number | undefined;
        readonly resolution?: string;
        readonly editionKey?: string | undefined;
        readonly presentationPartTotal?: number | undefined;
        readonly presentationGroupKey: string | undefined;
        readonly presentationPartIndex: number | undefined;
    }[];
}

export function decodeWatchDetail(value: unknown): WatchDetail {
    const path = "watch_detail";
    const obj = object(value, path);
    return {
        id: nonEmptyString(obj, "content_id", path),
        type: string(obj, "type", path),
        title: string(obj, "title", path),
        seriesId: optionalString(obj, "series_id", path),
        seasonNumber: optionalInteger(obj, "season_number", path),
        episodeNumber: optionalInteger(obj, "episode_number", path),
        ...episodeLabelMembers(obj, path),
        watch: decodeWatch(obj.user_data, `${path}.user_data`),
        ...decodePlaybackVariants(obj, path),
        versions: array(obj, "versions", path).map((entry, index) => {
            const versionPath = `${path}.versions[${index}]`;
            const version = object(entry, versionPath);
            const start = optionalInteger(version, "multi_episode_start", versionPath);
            const end = optionalInteger(version, "multi_episode_end", versionPath);
            const duration = integer(version, "duration_seconds", versionPath);
            if ((start === undefined) !== (end === undefined) || (start !== undefined && end !== undefined && (start < 1 || end < start)) || duration < 0) {
                throw new WireError(versionPath, "a nonnegative duration and a complete ordered episode range");
            }
            const resolution = optionalString(version, "resolution", versionPath);
            return {
                fileId: nonEmptyString(version, "file_id", versionPath), durationSeconds: duration,
                multiEpisodeStart: start, multiEpisodeEnd: end, ...(resolution === undefined ? {} : { resolution }),
                editionKey: optionalString(version, "edition_key", versionPath),
                presentationGroupKey: optionalString(version, "presentation_group_key", versionPath),
                presentationPartIndex: optionalInteger(version, "presentation_part_index", versionPath),
                presentationPartTotal: optionalInteger(version, "presentation_part_total", versionPath),
            };
        }),
    };
}

// --- The parts of item detail (CatalogItemDetail) the Home marquee and Continue Watching cards add ---

export interface MarqueeAudioTrack {
    /** Absent on the v2 wire today; Apple matches it first, then the position. */
    readonly index: number | undefined;
    readonly codec: string | undefined;
    readonly channels: number | undefined;
    readonly layout: string | undefined;
    readonly isDefault: boolean | undefined;
}

export interface MarqueeFile {
    readonly fileId: string;
    readonly resolution: string | undefined;
    readonly hdr: boolean | undefined;
    readonly codecVideo: string | undefined;
    readonly codecAudio: string | undefined;
    readonly container: string | undefined;
    readonly effectiveAudioTrackIndex: number | undefined;
    readonly audioTracks: readonly MarqueeAudioTrack[];
    readonly videoTracks: readonly { readonly dolbyVision: string | undefined; readonly videoRange: string | undefined }[];
    readonly subtitleTrackCount: number;
}

export interface MarqueeDetail {
    readonly id: string;
    readonly backdropUrl: string | undefined;
    readonly backdropThumbhash: string | undefined;
    readonly seriesBackdropUrl: string | undefined;
    readonly backdropIsEpisodeStill?: boolean | undefined;
    readonly posterUrl: string | undefined;
    readonly posterThumbhash: string | undefined;
    readonly posterIsEpisodeStill?: boolean | undefined;
    readonly contentRating?: string | undefined;
    readonly runtimeMinutes?: number | undefined;
    /** Calendar date, `YYYY-MM-DD`. */
    readonly airDate: string | undefined;
    readonly cast: readonly { readonly name: string; readonly order: number | undefined }[];
    /** `user_data.last_file_id`: the file this viewer last played. */
    readonly lastFileId: string | undefined;
    readonly versions: readonly MarqueeFile[];
}

/** The first Dolby Vision profile any video track publishes. */
function firstDolbyVision(version: WireObject, path: string): string | undefined {
    for (const [index, track] of optionalList(version, "video_tracks", path).entries()) {
        const trackPath = `${path}.video_tracks[${index}]`;
        const profile = optionalString(object(track, trackPath), "dolby_vision", trackPath);
        if (profile?.trim()) return profile;
    }
    return undefined;
}

function optionalBooleanField(obj: WireObject, key: string, path: string): boolean | undefined {
    return obj[key] === undefined ? undefined : boolean(obj, key, path);
}

function optionalList(obj: WireObject, key: string, path: string): unknown[] {
    return obj[key] === undefined ? [] : array(obj, key, path);
}

export function decodeMarqueeDetail(value: unknown): MarqueeDetail {
    const path = "item_detail";
    const obj = object(value, path);
    const userData = obj.user_data === undefined ? undefined : object(obj.user_data, `${path}.user_data`);
    return {
        id: string(obj, "content_id", path),
        backdropUrl: optionalString(obj, "backdrop_url", path),
        backdropThumbhash: optionalString(obj, "backdrop_thumbhash", path),
        seriesBackdropUrl: optionalString(obj, "series_backdrop_url", path),
        ...(obj.backdrop_is_episode_still === undefined ? {} : { backdropIsEpisodeStill: boolean(obj, "backdrop_is_episode_still", path) }),
        posterUrl: optionalString(obj, "poster_url", path),
        posterThumbhash: optionalString(obj, "poster_thumbhash", path),
        ...(obj.poster_is_episode_still === undefined ? {} : { posterIsEpisodeStill: boolean(obj, "poster_is_episode_still", path) }),
        contentRating: optionalString(obj, "content_rating", path),
        runtimeMinutes: optionalInteger(obj, "runtime", path),
        airDate: optionalString(obj, "air_date", path),
        cast: optionalList(obj, "cast", path).map((entry, index) => {
            const castPath = `${path}.cast[${index}]`;
            const credit = object(entry, castPath);
            return { name: string(credit, "name", castPath), order: optionalInteger(credit, "order", castPath) };
        }),
        lastFileId: userData === undefined ? undefined : optionalString(userData, "last_file_id", `${path}.user_data`),
        versions: optionalList(obj, "versions", path).map((entry, index) => {
            const filePath = `${path}.versions[${index}]`;
            const file = object(entry, filePath);
            return {
                fileId: string(file, "file_id", filePath),
                resolution: optionalString(file, "resolution", filePath),
                hdr: optionalBooleanField(file, "hdr", filePath),
                codecVideo: optionalString(file, "codec_video", filePath),
                codecAudio: optionalString(file, "codec_audio", filePath),
                container: optionalString(file, "container", filePath),
                effectiveAudioTrackIndex: optionalInteger(file, "effective_audio_track_index", filePath),
                audioTracks: optionalList(file, "audio_tracks", filePath).map((track, trackIndex) => {
                    const trackPath = `${filePath}.audio_tracks[${trackIndex}]`;
                    const audio = object(track, trackPath);
                    return { index: optionalInteger(audio, "index", trackPath), codec: optionalString(audio, "codec", trackPath), channels: optionalInteger(audio, "channels", trackPath), layout: optionalString(audio, "layout", trackPath), isDefault: optionalBooleanField(audio, "default", trackPath) };
                }),
                videoTracks: optionalList(file, "video_tracks", filePath).map((track, trackIndex) => {
                    const trackPath = `${filePath}.video_tracks[${trackIndex}]`;
                    const video = object(track, trackPath);
                    return { dolbyVision: optionalString(video, "dolby_vision", trackPath), videoRange: optionalString(video, "video_range", trackPath) };
                }),
                subtitleTrackCount: optionalList(file, "subtitle_tracks", filePath).length,
            };
        }),
    };
}
