// The places browse can show and what each route holds. Rendering belongs to browseRouteView.ts.

import type { ChannelRequest } from "../player/channelPlayer.ts";
import type { LiveBrowse } from "./liveTVBrowse.ts";
import type { Audiobook } from "../contracts/v2/audiobooks.ts";
import type { AudiobookPlayRequest } from "../player/audiobookController.ts";
import type { CatalogPage, Episode, HomeSection, ItemDetail, Season, SectionCollectionCard, UserLibrary } from "../contracts/v2/catalog.ts";
import type { RecommendationRow } from "../contracts/v2/recommendations.ts";
import type { CatalogBoxSetDetail } from "../contracts/v2/boxSets.ts";
import type { DetailsState } from "./detailsState.ts";
import type { FocusTarget, View } from "./browseFocus.ts";
import type { EpisodeSelection, PlayRequest, SeriesContext, SeriesLine, DetailSeed } from "./browseModel.ts";
import type { CalendarState } from "./calendarState.ts";
import type { BrowseChange, BrowseState, DiscoveryState, LibraryMode, LibrarySource } from "./libraryDiscovery.ts";
import type { PersonalFilter, PersonalSource } from "./personalLists.ts";
import type { ErrorState } from "./errorState.ts";
import type { NotificationsInbox } from "./notifications.ts";
import type { SettingsScreen } from "./settings.ts";
import type { SectionSnapshot } from "./sectionCatalogState.ts";
import type { RequestPage } from "./requestsModule.ts";
import type { PersonModule } from "./person.ts";
import type { SearchModule } from "./search.ts";
import type { CalendarHandlers } from "./calendarView.ts";
import type { ViewContext } from "./browseViews.ts";
import type { WatchPartyScreen } from "./watchParty.ts";
import type { BoxSetRowState } from "./boxSetRow.ts";
import type { CollectionPlacement } from "./collectionPlacement.ts";
import type { ItemCollectionsRowState } from "./itemCollectionsRow.ts";
import { el, loadingSpinner, loadingWordmark } from "./screen.ts";

/** Cards per catalog page: four grid rows. Only the shown page is kept. */
export const PAGE_SIZE = 24;

export interface Pages {
    page: CatalogPage | undefined;
    index: number;
    /** cursors[i] opens page i; page 0 has none. */
    cursors: (string | undefined)[];
    /** Visible item counts per page index, carried across cursor turns when client-side filtering strips items. */
    counts?: number[];
    /** True once any visited page in this cursor sequence had an inexact total. */
    inexact?: boolean;
}

type PersonalCollectionSource = Extract<LibrarySource, { groupKind: "user_collections" }>;
type LibraryResults = { readonly kind: "libraryResults"; readonly library: UserLibrary; readonly title: string; placement?: CollectionPlacement } & (
    | { readonly source: PersonalCollectionSource; snapshot: SectionSnapshot | undefined }
    | { readonly source: Exclude<LibrarySource, PersonalCollectionSource>; pages: Pages }
);

export type RouteData =
    | { readonly kind: "live"; readonly live: LiveBrowse }
    | { readonly kind: "for_you"; data: RecommendationRow[] | undefined }
    | { readonly kind: "notifications"; readonly inbox: NotificationsInbox }
    | { readonly kind: "notInterested"; readonly settings: SettingsScreen; data: SectionSnapshot | undefined; failedId?: string }
    | { readonly kind: "requests"; readonly page: RequestPage; readonly anchor?: string }
    | { readonly kind: "watchParty"; readonly watchParty: WatchPartyScreen; readonly anchor?: string }
    | { readonly kind: "calendar"; readonly calendar: CalendarState }
    | { readonly kind: "personal"; readonly source: PersonalSource; readonly anchor?: string; filter: PersonalFilter; pages: Pages; pendingIndex: number | undefined; error?: ErrorState | undefined; elsewhere?: boolean; watchlist?: BrowseState & { shown?: BrowseState["filter"] } }
    | { readonly kind: "home"; data: { libraries: UserLibrary[]; sections: HomeSection[] } | undefined }
    | { readonly kind: "homeSection"; readonly id: string; readonly title: string; readonly continuing: boolean; readonly isCollection: boolean; pages: Pages; pendingIndex: number | undefined }
    | { readonly kind: "resume"; readonly id: string; readonly title: string; readonly episode?: true; readonly startOver?: boolean; readonly selection?: EpisodeSelection; readonly seriesLine?: SeriesLine }
    | { readonly kind: "library"; readonly library: UserLibrary; pages: Pages; discovery?: DiscoveryState }
    | LibraryResults
    | { readonly kind: "search"; readonly search: SearchModule }
    | { readonly kind: "audiobook"; readonly id: string; readonly title: string; readonly seed?: DetailSeed; data: { book: Audiobook; details?: DetailsState } | undefined; /** The chapter picker covers the page. */ picker?: boolean; /** The full description screen covers the page. */ description?: boolean }
    | { readonly kind: "boxSet"; readonly id: string; readonly libraryId: string; readonly title: string; data: CatalogBoxSetDetail | undefined }
    | { readonly kind: "item"; readonly id: string; readonly title: string; readonly seriesContext?: SeriesContext; readonly seed?: DetailSeed; readonly fromRelated?: boolean; readonly libraryId?: string; error?: ErrorState; data: { detail: ItemDetail; seasons: Season[]; details?: DetailsState; boxSet?: BoxSetRowState; collections?: ItemCollectionsRowState } | undefined }
    | { readonly kind: "person"; readonly id: string; readonly title: string; readonly person: PersonModule }
    | { readonly kind: "season"; readonly seriesId: string; readonly seasonNumber: number; readonly title: string; readonly id?: string; readonly episodeId?: string; data: { episodes: Episode[]; detail: ItemDetail | undefined; details?: DetailsState } | undefined };

export type Route = RouteData & {
    /** Where focus was when another route covered this one. */
    focus: FocusTarget | undefined;
    failure: string | undefined;
    /** Apple ErrorState for the last failed read, which picks the error page's headline and buttons. */
    error?: ErrorState | undefined;
    slow: boolean;
    /** Shown data may be out of date (after playback): refresh it in place when shown. */
    stale: boolean;
};

export function newRoute(data: RouteData): Route {
    return { ...data, focus: undefined, failure: undefined, slow: false, stale: false };
}

export function newPages(): Pages {
    return { page: undefined, index: 0, cursors: [undefined], counts: [], inexact: false };
}

export type PersonalCollectionRoute = Extract<Route, { kind: "libraryResults"; source: PersonalCollectionSource }>;

export function isPersonalCollection(route: Route): route is PersonalCollectionRoute {
    return route.kind === "libraryResults" && "snapshot" in route;
}

export function libraryResults(library: UserLibrary, title: string, source: LibrarySource): Route {
    return source.kind === "collection" && source.groupKind === "user_collections"
        ? newRoute({ kind: "libraryResults", library, title, source, snapshot: undefined })
        : newRoute({ kind: "libraryResults", library, title, source, pages: newPages() });
}

export type BrowseRoute = Extract<Route, { kind: "library" | "personal" }>;

export interface RouteHandlers {
    readonly playChannel?: ((request: ChannelRequest) => void) | undefined;
    readonly browse: (route: BrowseRoute, change: BrowseChange) => void;
    readonly more: (route: Extract<Route, { kind: "library" }>) => void;
    readonly preserve: (route: BrowseRoute) => boolean;
    readonly gridColumns: number;
    /** The rating sources the server shows (`GET /capabilities/ratings`); empty until it answers, so a hidden rating sort is never offered early. */
    readonly ratingSources: ReadonlySet<string>;
    readonly shuffle: { readonly starting: boolean; readonly failure: string | undefined; readonly start: () => void; readonly dismiss: () => void } | undefined;
    readonly calendar: (route: Extract<Route, { kind: "calendar" }>) => CalendarHandlers;
    readonly personalFilter: (route: Extract<Route, { kind: "personal" }>, filter: PersonalFilter) => void;
    readonly audiobooksEnabled?: (() => boolean) | undefined;
    readonly audiobookPicker: (route: Extract<Route, { kind: "audiobook" }>, open: boolean) => void;
    readonly audiobookDescription: (route: Extract<Route, { kind: "audiobook" }>, open: boolean) => void;
    readonly morePersonal: (route: Extract<Route, { kind: "personal" }>) => void;
    readonly moreCollection: (route: PersonalCollectionRoute) => void;
    readonly signIn: (() => void) | undefined;
    readonly context: ViewContext;
    readonly focusDefault: () => void;
    /** A read is in flight. */
    readonly busy: boolean;
    readonly openSearch: () => void;
    readonly push: (route: Route) => void;
    /** Opens a card of a row of collections: a server collection in its library, a personal one on its own page. */
    readonly openCollection: (card: SectionCollectionCard, library: UserLibrary | undefined) => void;
    readonly pop: () => void;
    readonly play: (request: PlayRequest) => void;
    readonly playAudiobook?: ((request: AudiobookPlayRequest) => void) | undefined;
    readonly chooseProfile: () => void;
    readonly manageServers?: (() => void) | undefined;
    readonly retry: (route: Route) => void;
    readonly turn: (route: Route, pages: Pages, step: -1 | 1) => void;
    readonly mode: (route: Extract<Route, { kind: "library" }>, mode: LibraryMode) => void;
}
/** Apple tvOS HomeView, RecommendationsView, and PersonDetailView while initially loading. */
export function pageLoadingView(name: string, label: string, back?: () => void): View {
    const page = el("div", "home-loading");
    page.tabIndex = 0;
    page.setAttribute("aria-label", label);
    page.setAttribute("data-focus", "loading");
    page.append(loadingWordmark(), loadingSpinner());
    return {
        name,
        content: [page],
        zones: [{ id: "loading", layout: "row", items: [{ key: "loading", element: page }] }],
        focus: { zone: "loading", key: "loading" },
        back,
    };
}
