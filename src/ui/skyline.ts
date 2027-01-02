import type { Clock } from "../api/clock.ts";
import type { Card, UserLibrary } from "../contracts/v2/catalog.ts";
import type { PublicStorage } from "../session/deviceIdentity.ts";
import type { FocusItem, FocusTarget, View, Zone } from "./browseFocus.ts";
import { artworkUrl } from "./browseModel.ts";
import { marqueeBadges, marqueeMeta, marqueeRating, marqueeTitle } from "./cardPresentation.ts";
import { actionButton, zoneNode } from "./browseViews.ts";
import { el, onDecoded } from "./screen.ts";
import { TMDB_LOGO_PATH } from "./acknowledgements.ts";
import { SCROLL_START_EVENT, SkylineScroll } from "./skylineScroll.ts";
import { MARQUEE_REST_MILLISECONDS, type EnrichedHeroArtwork, type HeroEnrichmentState } from "./homeEnrichment.ts";
import { profileMenuAvatar } from "./navigationAvatar.ts";
import { navigationRoots, type NavigationRoot } from "./navigation.ts";
import type { PrimaryMenu } from "../contracts/v2/navigation.ts";
import { menuIcon, trailingIcon } from "./navigationIcon.ts";
import { remoteKey } from "./keys.ts";
import { heldSelect, moveSelect } from "./selectRelease.ts";
import { HeroWash, heroBackdrop, heroCover, resolveHeroArtwork, type CoverAspect, type HeroArtwork, type Tints, type WashSink } from "./heroBackdrop.ts";
import { hidesCardOverview, hidesMarqueeBackdrop, hidesMarqueePoster, marqueeUsesSeriesArt, type EpisodeSpoilerSettings } from "./episodeSpoilers.ts";
import { DescriptionTranslations, MARQUEE_TRANSLATION_DWELL_MS, marqueeTranslationRequest } from "./descriptionTranslation.ts";
import type { LibraryMode } from "./libraryDiscovery.ts";
import { documentIsRightToLeft } from "../i18n/direction.ts";
import { type MessageKey, translate } from "../i18n/translate.ts";
import type { PersonalSource } from "./personalLists.ts";
import { waveformIcon } from "../player/playerIcons.ts";
import { signOutConfirmationCopy } from "./signOutConfirmation.ts";
import { PERFORMANCE_MODE_CHANGE, performanceMode, reducedMotion } from "./performanceMode.ts";

export interface SkylineNowPlaying {
    readonly title: string;
    readonly paused: boolean;
    readonly onOpen: () => void;
}

type VideoTab = "movies" | "series" | "music" | "audiobooks";

/** TVTopMenuBar.swift: the spoken name of a libraries panel, by library type. */
const LIBRARIES_SPOKEN = { movies: "menu.libraries.moviesSpoken", series: "menu.libraries.seriesSpoken", music: "menu.libraries.musicSpoken", audiobooks: "menu.libraries.audiobooksSpoken" } as const satisfies Record<VideoTab, MessageKey>;
/** The menu rows that open a personal list (TVTopMenuBar.swift:1212-1214, :1391). */
const PERSONAL_MENU_TITLES = { watchlist: "menu.watchlist", favorites: "menu.favorites", history: "menu.history" } as const satisfies Record<PersonalSource, MessageKey>;
/** TVLibraryPillRow: the three destinations a library offers. */
const MODE_TITLES = { Recommended: "library.recommended", Collections: "library.collections", Browse: "library.browse" } as const satisfies Record<LibraryMode, MessageKey>;

/** `SiloTheme.Skyline.marqueeCrossfadeDuration` (silo-apple 85679e7 `Theme/SiloTheme.swift:304`). */
const MARQUEE_CROSSFADE_MILLISECONDS = 240;
/** `SiloTheme.Skyline.marqueeBackdropHoldCapMilliseconds` (`Theme/SiloTheme.swift:309`). */
const MARQUEE_BACKDROP_HOLD_CAP_MILLISECONDS = 320;
/** The longest close fade: the sign-out confirmation's easeOut(0.2) (`Components/AccountRemovalConfirmation.swift:34`). */
const PANEL_LEAVE_MILLISECONDS = 200;
/** SiloTheme.Skyline.cascadeMaxVisibleRows: a longer library list scrolls inside the panel. */
const LIBRARY_LIST_MAX_ROWS = 6;
/** SiloTheme.Skyline.cascadeDwellMilliseconds (silo-apple b4e4855e Theme/SiloTheme.swift:164). */
const DWELL_MILLISECONDS = 120;
/** SiloTheme.Skyline.flyoutFollowDebounceMilliseconds (silo-apple b4e4855e Theme/SiloTheme.swift:193). */
const FLYOUT_FOLLOW_MILLISECONDS = 150;

interface ProfileMenu {
    readonly notifications?: () => void;
    readonly requests?: () => void;
    readonly watchParty?: () => void;
    readonly settings?: () => void;
    readonly personal?: (source: PersonalSource) => void;
    readonly name: string;
    readonly switchProfile: () => void;
    readonly addProfile?: () => void;
    /** Profiles in the open account's cached list; 0 before one was read. */
    readonly profileCount?: () => number;
    readonly profileLimit?: () => number | undefined;
    readonly signOut?: () => void;
    readonly switchServer?: () => void;
    readonly serverName?: () => string | undefined;
    readonly multiAccountOnServer?: () => boolean;
    readonly onOpen?: () => void;
    readonly accountName?: string;
    readonly lastAccount?: boolean;
}

type RootTarget = "home" | "search" | "calendar" | "for_you" | "live" | UserLibrary;

function replaceNodes(container: HTMLElement, nodes: readonly HTMLElement[]): void {
    while (container.firstChild !== null) container.removeChild(container.firstChild);
    for (const node of nodes) container.appendChild(node);
}

function renderMetaLine(card: Card, continuing: boolean): HTMLElement {
    const metaLine = el("div", "skyline-meta-line");
    const rating = card.contentRating?.trim();
    if (rating) metaLine.appendChild(el("span", "skyline-chip", rating.toUpperCase()));
    const meta = marqueeMeta(card, continuing);
    const score = marqueeRating(card);
    if (meta.lead.length > 0 || score !== undefined || meta.trailing.length > 0) {
        // The rating keeps its width; the text around it truncates first (Apple metaText).
        const text = el("span", "skyline-meta");
        const parts: HTMLElement[] = [];
        if (meta.lead.length > 0) parts.push(el("span", "skyline-meta-lead", meta.lead.join(" · ")));
        if (score !== undefined) {
            const entry = el("span", "skyline-rating");
            entry.setAttribute("aria-label", `${score.name} ${score.display}`);
            if (score.name === "TMDB") {
                const logo = el("img", "skyline-rating-logo");
                logo.alt = "";
                logo.src = TMDB_LOGO_PATH;
                entry.append(logo, el("span", "skyline-rating-score", score.display));
            } else entry.append(el("span", "skyline-rating-mark", score.name), el("span", "skyline-rating-score", score.display));
            parts.push(entry);
        }
        if (meta.trailing.length > 0) parts.push(el("span", "skyline-meta-trailing", meta.trailing.join(" · ")));
        parts.forEach((part, index) => { if (index > 0) text.appendChild(el("span", "skyline-meta-dot", " · ")); text.appendChild(part); });
        metaLine.appendChild(text);
    }
    return metaLine;
}

/** Root chrome owns no requests. Only explicit activation changes the route or library. */
export class Skyline {
    private requestsEnabled = false;
    private showAudiobooks = false;
    private liveEnabled = false;
    setRequestsEnabled(enabled: boolean): void {
        if (this.requestsEnabled === enabled) return;
        this.requestsEnabled = enabled;
        if (this.profileOpen) this.rebuildProfile();
        else if (!enabled) this.selector.querySelector('[data-focus="requests"]')?.remove();
    }

    private notificationsCount: number | undefined;
    setNotifications(count: number | undefined): void {
        if (count === this.notificationsCount) return;
        this.notificationsCount = count;
        if (this.profileOpen) this.rebuildProfile();
    }

    restoreNotificationsFocus(): void {
        if (this.notificationsCount !== undefined) this.openProfile(false, false, "notifications");
    }

    private watchPartyEnabled = false;
    private watchPartyEngaged = false;
    setWatchPartyEnabled(enabled: boolean): void {
        if (this.watchPartyEnabled === enabled) return;
        this.watchPartyEnabled = enabled;
        if (this.profileOpen) this.rebuildProfile();
        else if (!enabled) this.selector.querySelector('[data-focus="watch-party"]')?.remove();
    }
    setWatchPartyEngaged(engaged: boolean): void {
        if (this.watchPartyEngaged === engaged) return;
        this.watchPartyEngaged = engaged;
        if (this.profileOpen) this.rebuildProfile();
    }

    private routeBack: (() => boolean | void) | undefined;
    private readonly nav = el("nav", "browse-nav");
    private readonly tabs = el("div", "skyline-tabs");
    private readonly roots = el("div", "skyline-roots");
    private menu: PrimaryMenu | null = null;
    private navigationIdentity = "";
    private panelAnchor: string | undefined;
    private shortcutSelection: string | undefined;
    private panelLibrary: UserLibrary | undefined;
    private confirmation = false;

    /** True while the Sign Out confirmation dialog is open over Skyline. */
    get confirmationOpen(): boolean {
        return this.confirmation;
    }
    private avatarReference: string | undefined;
    private avatarText: string | undefined;
    private readonly tools = el("div", "skyline-tools");
    private readonly selector = el("div", "skyline-selector skyline-panel");
    private readonly marquee = el("div", "skyline-marquee");
    private readonly body = el("div", "skyline-content");
    private readonly scrim = el("div", "skyline-dropdown-scrim");
    private readonly flyout = el("div", "skyline-selector skyline-panel skyline-flyout");
    /** Copies of a closed panel fading out, as Apple's persistent panels do; never focusable or announced. */
    private readonly leaving = el("div", "skyline-leaving");
    private clearLeaving = (): void => undefined;
    /** Where, in the open panel, its scale is anchored: under the tab or avatar centre. */
    private panelOrigin = 0;
    private flyoutItem: FocusItem | undefined;
    private flyoutItems: FocusItem[] = [];
    private libraryRow: FocusItem | undefined;
    private cancelFlyout = (): void => undefined;
    private readonly scroll = new SkylineScroll();
    private libraries: readonly UserLibrary[] = [];
    private items: FocusItem[] = [];
    private panel: FocusItem[] = [];
    private panelTab: VideoTab | undefined;
    private profileOpen = false;
    private dismissedAnchor: string | undefined;
    private cancelDwell = (): void => undefined;
    private previewId: string | undefined;
    /** The marquee's backdrop layer and what it draws; the text layer above it follows focus on its own. */
    private art: HTMLElement | undefined;
    private pendingLogo: HTMLImageElement | undefined;
    private cancelLogo = (): void => undefined;
    private artKey: string | undefined;
    /** TVRootHeroBackdrop.hasDisplayedArtwork: only artwork after the first crossfades. */
    private artShown = false;
    private cancelRest = (): void => undefined;
    /** The backdrop swap waiting out the 150 ms rest, then one a row scroll holds. */
    private restingBackdrop: (() => void) | undefined;
    private heldBackdrop: (() => void) | undefined;
    /** setBackdropDeferred: a row-change scroll holds the backdrop until its 320 ms cap. */
    private rowScrolling = false;
    private cancelHoldCap = (): void => undefined;
    private readonly tints = new Map<string, Tints>();
    /** TVHeroAmbientWash: one tint wash under every backdrop the marquee shows. */
    private readonly wash: HeroWash;
    /** The 190 px top scrim every Home backdrop carries, shared: it sits above all of them, so a crossfade blends the art under one strip. */
    private readonly topScrim = el("div", "skyline-hero-scrim");
    private selected = "home";
    private sharedScene = false;
    private scopes = new Map<VideoTab, string>();
    private visible = false;
    private immediatePreview = true;
    private readonly container: HTMLElement;
    private readonly clock: Clock;
    private readonly activate: (target: RootTarget, mode?: LibraryMode, keepBarFocus?: boolean) => void;
    private readonly profiles: ProfileMenu;
    private readonly refresh: (focus?: FocusTarget) => void;
    private readonly storage: PublicStorage | undefined;
    private readonly storageKey: string;
    private readonly baseUrl: string;
    /** Whether the profile's title-art setting lets a logo replace the marquee title. */
    titleArt: () => boolean = () => false;
    /** Profile spoiler switches. Off until browse installs the owner. */
    spoilers: () => EpisodeSpoilerSettings = () => ({ hidesImages: false, hidesOverviews: false });
    filled: (card: Card) => Card = card => card;
    /** A row change starts the focused card's detail read without the 150 ms rest (restForRowChange). */
    rowChangeRead: () => void = () => undefined;
    /** What Home's detail reads added for a title: the aired and cast line, and Continue Watching's saved-file chips. */
    details: (card: Card, continuing: boolean) => { readonly line: string | undefined; readonly badges: readonly string[] | undefined } = () => ({ line: undefined, badges: undefined });
    heroEnrichment: (card: Card, continuing: boolean) => { readonly canLoad: boolean; readonly state: HeroEnrichmentState; readonly artwork: EnrichedHeroArtwork | undefined } = () => ({ canLoad: false, state: "notStarted", artwork: undefined });
    translations: DescriptionTranslations | undefined;
    private shown: { card: Card; row: string; continuing: boolean; featured: boolean } | undefined;
    /** True while this visit's scene includes the marquee. Calendar and Settings do not. */
    private marqueeShown = false;
    /** True after a dwell is scheduled and until it fires or is cancelled. */
    private translationArmed = false;
    private cancelTranslation = (): void => undefined;

    constructor(
        container: HTMLElement,
        clock: Clock,
        activate: (target: RootTarget, mode?: LibraryMode, keepBarFocus?: boolean) => void,
        profiles: ProfileMenu,
        refresh: (focus?: FocusTarget) => void,
        storage: PublicStorage | undefined,
        storageKey: string,
        baseUrl: string,
    ) {
        this.container = container;
        this.clock = clock;
        this.activate = activate;
        this.profiles = profiles;
        this.refresh = refresh;
        this.storage = storage;
        this.storageKey = storageKey;
        this.baseUrl = baseUrl;
        this.nav.setAttribute("aria-label", "Main navigation");
        this.tabs.setAttribute("role", "tablist");
        const wordmark = el("img", "skyline-wordmark");
        wordmark.src = "img/auger-wordmark.png";
        wordmark.alt = "Auger";
        this.nav.append(wordmark, this.tabs, this.tools);
        this.selector.setAttribute("role", "menu");
        this.selector.hidden = true;
        this.scrim.hidden = true;
        this.scrim.addEventListener("click", () => { if (this.confirmation) this.back(); });
        this.flyout.hidden = true;
        this.flyout.setAttribute("role", "menu");
        this.leaving.setAttribute("aria-hidden", "true");
        this.leaving.inert = true;
        this.wash = new HeroWash(clock);
        this.topScrim.hidden = true;
        this.marquee.prepend(this.wash.element, this.topScrim);
        this.marquee.setAttribute("aria-live", "polite");
        this.marquee.setAttribute("aria-atomic", "true");
        container.addEventListener("focusin", this.onFocus);
        document.addEventListener(PERFORMANCE_MODE_CHANGE, this.onPerformanceMode);
        window.addEventListener("resize", this.onResize);
        container.addEventListener("keydown", this.onKey, true);
        this.body.addEventListener(SCROLL_START_EVENT, this.onRowScrollStart);
    }

    private readonly onResize = (): void => {
        if (this.visible) this.syncTabLayout();
    };

    /**
     * TVTopMenuBar.tabCluster / centeredTabCluster(compact:) (silo-apple b4e4855e TVTopMenuBar.swift:488-526, :568-573):
     * when Live TV is present, widen the centered lane to clear wordmark + gap on each side and try compact spacing
     * (4 px gap, 24 pt font, 18 pt horizontal padding) before falling back to horizontal scrolling.
     */
    private syncTabLayout(): void {
        this.tabs.classList.remove("skyline-tabs-wide", "skyline-tabs-compact");
        if (!this.liveEnabled || !this.tabs.isConnected) return;
        if (this.rootItems.length > 0 && this.rootItems[0]!.element.offsetWidth === 0) return;
        const available = (this.nav.clientWidth || 1744) - 208;
        const measure = (gap: number): number => {
            const searchWidth = this.searchItem?.element.offsetWidth || 58;
            const rootWidths = this.rootItems.reduce((sum, item) => sum + item.element.offsetWidth, 0);
            const rootsGap = Math.max(0, this.rootItems.length - 1) * gap;
            return searchWidth + gap + rootWidths + rootsGap + gap + 58;
        };
        if (measure(8) <= available) {
            this.tabs.classList.add("skyline-tabs-wide");
            return;
        }
        this.tabs.classList.add("skyline-tabs-compact");
        if (measure(4) > available) this.tabs.classList.remove("skyline-tabs-compact");
    }

    private avatarState: { readonly name: string; readonly reference: string | undefined; readonly baseUrl: string; readonly text?: string | undefined } | undefined;
    private nowPlayingState: SkylineNowPlaying | undefined;
    private rootItems: FocusItem[] = [];
    private searchItem: FocusItem | undefined;
    private profileItem: FocusItem | undefined;
    private nowPlayingItem: FocusItem | undefined;

    private buildNowPlayingElement(state: SkylineNowPlaying): FocusItem {
        const mini = actionButton("audiobook-now-playing", "", () => this.nowPlayingState?.onOpen());
        mini.element.classList.add("skyline-now-playing");
        mini.element.innerHTML = `${waveformIcon()}<span class="skyline-now-playing-label"></span>`;
        this.updateNowPlayingElement(mini, state);
        return mini;
    }

    private updateNowPlayingElement(item: FocusItem, state: SkylineNowPlaying): void {
        item.element.classList.toggle("is-paused", state.paused);
        item.element.setAttribute("aria-label", translate("audiobook.miniPlayer.nowPlaying", { title: state.title }));
        item.element.setAttribute("title", translate("audiobook.miniPlayer.openHint"));
        const label = item.element.querySelector(".skyline-now-playing-label");
        if (label !== null) label.textContent = state.title;
    }

    private syncItems(): void {
        if (this.searchItem === undefined || this.profileItem === undefined) return;
        this.items = [
            this.searchItem,
            ...this.rootItems,
            ...(this.nowPlayingItem === undefined ? [] : [this.nowPlayingItem]),
            this.profileItem,
        ];
    }

    private rebuildToolsDom(): void {
        if (this.searchItem === undefined || this.profileItem === undefined) return;
        const toolItems: FocusItem[] = [];
        if (this.nowPlayingState !== undefined) {
            this.nowPlayingItem ??= this.buildNowPlayingElement(this.nowPlayingState);
            this.updateNowPlayingElement(this.nowPlayingItem, this.nowPlayingState);
            toolItems.push(this.nowPlayingItem);
        } else {
            this.nowPlayingItem = undefined;
        }
        toolItems.push(this.profileItem);
        this.syncItems();
        replaceNodes(this.tools, toolItems.map(item => item.element));
    }

    /** Shows or updates the minimized audiobook shortcut beside the profile avatar; returns true when item membership changed. */
    setNowPlaying(state: SkylineNowPlaying | undefined): boolean {
        const had = this.nowPlayingState !== undefined;
        const has = state !== undefined;
        this.nowPlayingState = state;
        if (!had && !has) return false;
        if (had && has && state !== undefined) {
            if (this.nowPlayingItem !== undefined) this.updateNowPlayingElement(this.nowPlayingItem, state);
            return false;
        }
        if (this.searchItem === undefined || this.profileItem === undefined) return had !== has;
        const focusedNowPlaying = this.nowPlayingItem !== undefined && document.activeElement === this.nowPlayingItem.element;
        if (state !== undefined) {
            this.nowPlayingItem = this.buildNowPlayingElement(state);
            this.tools.insertBefore(this.nowPlayingItem.element, this.profileItem.element);
        } else {
            this.nowPlayingItem?.element.remove();
            this.nowPlayingItem = undefined;
        }
        this.syncItems();
        if (focusedNowPlaying) this.profileItem.element.focus({ preventScroll: true });
        return true;
    }

    private rootItem(root: NavigationRoot): FocusItem {
        const item = actionButton(root.key, root.title, () => {
            if (root.key === "movies" || root.key === "series" || root.key === "music" || root.key === "audiobooks") {
                const library = this.scope(root.key);
                if (library !== undefined) this.commit({ ...library, type: root.key });
            } else this.commit(root.key);
        });
        item.element.setAttribute("role", "tab");
        if (root.key === "movies" || root.key === "series" || root.key === "audiobooks" || root.key === "for_you") item.element.setAttribute("aria-haspopup", "menu");
        // topBar.hint.forYou (TVTopMenuBar.swift:484, :501-502).
        if (root.key === "for_you") item.element.setAttribute("aria-description", translate("topBar.hint.forYou"));
        return item;
    }

    update(libraries: readonly UserLibrary[]): void {
        this.libraries = libraries;
        const roots = navigationRoots(this.menu, libraries, this.requestsEnabled, this.showAudiobooks, this.liveEnabled);
        // Live is always last. Keep every other tab, including an open menu's anchor, mounted.
        const identity = JSON.stringify(roots.filter(root => root.key !== "live"));
        if (identity === this.navigationIdentity || !this.selector.hidden) {
            const live = roots.find(root => root.key === "live");
            if (!!live === (this.rootItems.at(-1)?.key === "live")) return;
            if (live) {
                const item = this.rootItem(live);
                this.rootItems.push(item);
                this.roots.append(item.element);
            } else this.rootItems.pop()?.element.remove();
            this.syncItems();
            this.syncSelection(this.selected, false);
            this.syncTabLayout();
            const anchor = this.rootItems.find(item => item.key === this.panelAnchor);
            if (anchor) this.positionRootPanel(anchor);
            return;
        }
        const focusedKey = this.items.find((item) => item.element === document.activeElement)?.key;
        this.navigationIdentity = identity;
        this.close();
        const rootItems = roots.map(root => this.rootItem(root));
        const searchItem = actionButton("search", "", () => this.commit("search"));
        const profileItem = actionButton("profiles", this.profiles.name.slice(0, 1).toUpperCase(), () => this.openProfile(true));
        this.rootItems = rootItems;
        this.searchItem = searchItem;
        this.profileItem = profileItem;
        this.nowPlayingItem = this.nowPlayingState === undefined ? undefined : this.buildNowPlayingElement(this.nowPlayingState);
        searchItem.element.setAttribute("aria-label", translate("topBar.search"));
        searchItem.element.classList.add("skyline-search");
        profileItem.element.setAttribute("aria-label", translate("topBar.profileButton"));
        profileItem.element.classList.add("skyline-profile");
        profileItem.element.setAttribute("aria-haspopup", "menu");
        replaceNodes(this.roots, rootItems.map(item => item.element));
        const balance = el("span", "skyline-search-balance");
        balance.setAttribute("aria-hidden", "true");
        replaceNodes(this.tabs, [searchItem.element, this.roots, balance]);
        this.rebuildToolsDom();
        this.syncSelection(this.selected, false);
        if (this.avatarState !== undefined) this.applyAvatar(this.avatarState);
        // Removing the focused tab moves focus to the next control, the first title. Put the same
        // tab back when it is still in the strip, before that move can be recorded as content focus.
        if (focusedKey !== undefined) this.items.find((item) => item.key === focusedKey)?.element.focus({ preventScroll: true });
        this.syncTabLayout();
        this.updateChrome();
    }

    setMenu(menu: PrimaryMenu | null): void { this.menu = menu; this.update(this.libraries); }

    /** The local Show Audiobooks opt-in: the Audiobooks tab appears or goes with it. */
    setShowAudiobooks(show: boolean): void {
        if (this.showAudiobooks === show) return;
        this.showAudiobooks = show;
        this.update(this.libraries);
    }

    /** Live TV is exposed only after the profile-scoped capability probe allows it. */
    setLiveEnabled(enabled: boolean): void {
        if (this.liveEnabled === enabled) return;
        this.liveEnabled = enabled;
        this.update(this.libraries);
    }

    /** The shown language changed: the roots read again in it. */
    relabel(): void {
        this.update(this.libraries);
    }

    private forType(type: VideoTab): readonly UserLibrary[] {
        return this.libraries.filter((library) => library.type === type || (type !== "music" && type !== "audiobooks" && library.type === "mixed"));
    }

    private scope(type: VideoTab): UserLibrary | undefined {
        let id = this.scopes.get(type);
        if (id === undefined) {
            try { id = this.storage?.getItem(`${this.storageKey}:${type}`) ?? undefined; } catch { /* Session scope remains available when storage is blocked. */ }
        }
        return this.forType(type).find((library) => library.id === id) ?? this.forType(type)[0];
    }


    private commit(target: RootTarget, mode?: LibraryMode, keepBarFocus = false): void {
        if (!this.visible) return;
        const anchor = this.panelAnchor;
        this.shortcutSelection = typeof target !== "string" && this.panelAnchor?.startsWith("library:") ? this.panelAnchor : undefined;
        if (typeof target !== "string") {
            const type = this.panelTab ?? (target.type === "series" ? "series" : target.type === "music" ? "music" : target.type === "audiobooks" ? "audiobooks" : "movies");
            this.scopes.set(type, target.id);
            try { this.storage?.setItem(`${this.storageKey}:${type}`, target.id); } catch { /* Keep the selection for this session. */ }
        }
        this.close();
        // Loading can briefly restore the tab before content takes focus.
        this.dismissedAnchor = anchor;
        this.cancelDwell();
        this.activate(target, mode, keepBarFocus);
    }

    setAvatar(name: string, reference: string | undefined, baseUrl: string, text?: string): void {
        this.avatarReference = reference;
        this.avatarText = text;
        this.avatarState = { name, reference, baseUrl, text };
        this.applyAvatar(this.avatarState);
    }

    private applyAvatar(state: NonNullable<Skyline["avatarState"]>): void {
        const profile = this.items.find(item => item.key === "profiles");
        const identity = JSON.stringify([state.name, state.reference, state.baseUrl, state.text]);
        if (profile === undefined || (profile.element.firstElementChild as HTMLElement | null)?.dataset.avatarIdentity === identity) return;
        const avatar = profileMenuAvatar(state.name, state.reference, state.text, state.baseUrl, 58);
        avatar.dataset.avatarIdentity = identity;
        replaceNodes(profile.element, [avatar]);
    }

    private syncSelection(selected: string, animate: boolean): void {
        for (const item of this.items) {
            const current = item.key === selected ? "page" : "false";
            const previous = item.element.getAttribute("aria-current");
            // TVTopMenuCapsuleChrome: a selection change eases over 0.18 s; a focus change springs. Focusing a tab ends it.
            if (animate && previous !== null && previous !== current && item.element !== document.activeElement) item.element.setAttribute("data-selection-motion", "");
            item.element.setAttribute("aria-current", current);
            if (item.element.getAttribute("role") === "tab") item.element.setAttribute("aria-selected", String(item.key === selected));
        }
    }

    private syncSurfaceState(): void {
        this.nav.inert = this.confirmation;
        this.body.inert = this.confirmation;
        if (this.confirmation) {
            this.nav.setAttribute("aria-hidden", "true");
            this.body.setAttribute("aria-hidden", "true");
        } else {
            this.nav.removeAttribute("aria-hidden");
            this.body.removeAttribute("aria-hidden");
        }
    }

    private buildChromeZones(selected: string): Zone[] {
        const zones: Zone[] = [{ id: "nav", layout: "row", items: this.items, entry: selected }];
        if (!this.selector.hidden) zones.push({ id: "selector", layout: this.confirmation ? "row" : "column", items: this.panel });
        if (!this.flyout.hidden) zones.push({ id: "flyout", layout: "column", items: this.flyoutItems });
        return zones;
    }

    /** Recomputes chrome inert/hidden state and focus zones in place without redrawing page content. */
    syncChrome(baseZones: readonly Zone[]): readonly Zone[] {
        this.syncSurfaceState();
        const zones = this.buildChromeZones(this.selected);
        return this.confirmation ? zones.filter(zone => zone.id === "selector") : [...zones, ...baseZones];
    }

    decorate(view: View, selected: string, preview: boolean, routeBack?: () => boolean | void, libraryKey?: string): View {
        const libraryRoot = selected === "movies" || selected === "series" || selected === "music" || selected === "audiobooks";
        if (libraryRoot && this.shortcutSelection !== undefined && libraryKey?.startsWith(`${this.shortcutSelection}:`)) selected = this.shortcutSelection;
        this.routeBack = routeBack;
        this.visible = true;
        this.marqueeShown = preview;
        // Home to Calendar drops the marquee without hide(). The dwell must not finish off screen.
        if (!preview) this.leaveTranslation();
        if (this.selected !== selected) this.immediatePreview = true;
        this.selected = selected;
        this.sharedScene = preview && (libraryRoot || selected === "home" || selected === "for_you");
        if (preview && libraryRoot && view.focus === undefined) view = { ...view, focus: { zone: "nav", key: selected } };
        this.syncSelection(selected, true);
        const zones = this.buildChromeZones(selected);
        const prepare = (): void => {
            // FocusHost has saved the viewport before child views move cached nodes.
            view.prepare?.();
            this.container.classList.add("skyline-root");
            this.container.classList.toggle("skyline-preview", preview);
            this.container.classList.toggle("skyline-home", this.sharedScene);
            this.container.classList.toggle("skyline-library", preview && libraryRoot && !this.sharedScene);
            this.container.classList.toggle("skyline-grid", !preview && (libraryRoot || selected === "profiles" || view.name.startsWith("personal:")));
            // A retained node (Browse's letter rail) must not move: a move blurs its focused child and resets its scroll. Replaced
            // siblings in front of its slot go instead. Removing every replaced sibling first would empty a scrolling page for a
            // moment and clamp its offset, which moves Search's spatial navigation.
            const retained = new Set<Element>(view.content);
            view.content.forEach((node, index) => {
                let existing = this.body.children[index];
                if (existing !== node && node.parentElement === this.body) {
                    while (existing !== undefined && existing !== node && !retained.has(existing)) {
                        existing.remove();
                        existing = this.body.children[index];
                    }
                }
                if (existing !== node) this.body.insertBefore(node, existing ?? null);
            });
            while (this.body.children.length > view.content.length) this.body.lastElementChild?.remove();
            this.syncTabLayout();
        };
        this.syncSurfaceState();
        if (preview && !this.translationArmed) this.armTranslation();
        // The bar, its menus and the hero layers are the shell's, not the view's: FocusHost leaves their direction to the page.
        for (const node of [this.scrim, this.nav, this.selector, this.flyout, this.leaving, this.marquee]) node.setAttribute("data-chrome", "");
        return { ...view, prepare, transition: { key: libraryKey ?? selected, group: selected }, content: [this.scrim, this.nav, this.selector, this.flyout, this.leaving, ...(preview ? [this.marquee] : []), this.body], zones: this.confirmation ? zones.filter(zone => zone.id === "selector") : [...zones, ...view.zones], back: selected === "search" ? view.back : () => this.back() };
    }

    hide(): void {
        this.routeBack = undefined;
        this.visible = false;
        this.marqueeShown = false;
        this.close();
        this.clearLeaving();
        this.suspendBackdrop();
        this.leaveTranslation();
        this.container.classList.remove("skyline-root", "skyline-preview", "skyline-library", "skyline-home");
    }

    /** Redraws the shown preview, as when the title-art answer lands. */
    repaint(): void {
        const shown = this.shown;
        if (shown === undefined || this.previewId !== `${shown.row}:${shown.card.id}`) return;
        this.draw(shown.card, shown.row, shown.continuing, shown.featured);
        if (!this.backdropPending()) this.showBackdrop(shown.card, shown.continuing, false, false);
    }

    /** Fills in what a detail read added for the shown title, in place, when its answer lands. */
    refreshDetails(id: string): void {
        const shown = this.shown;
        if (shown === undefined || shown.card.id !== id) return;
        const layer = this.marquee.querySelector<HTMLElement>(".skyline-marquee-layer:not(.skyline-outgoing)");
        if (layer !== null) this.fillDetails(layer, shown.card, shown.continuing);
        if (!this.backdropPending()) this.showBackdrop(shown.card, shown.continuing, true, false);
    }

    /** The shown language changed: the marquee's meta, detail line and chips are written again for the title on show. */
    repaintShown(): void {
        if (this.shown !== undefined) this.refreshDetails(this.shown.card.id);
    }

    private fillDetails(layer: HTMLElement, card: Card, continuing: boolean): void {
        // A detail answer usually changes little: nodes that read the same stay, so the marquee is not laid out and painted again.
        const meta = layer.querySelector(".skyline-meta-line"), fresh = renderMetaLine(this.filled(card), continuing);
        if (meta !== null && !meta.isEqualNode(fresh)) meta.replaceWith(fresh);
        const details = this.details(card, continuing);
        const line = layer.querySelector(".skyline-detail-line");
        if (line !== null) {
            let text = line.querySelector(".skyline-detail-text");
            if (text === null) {
                text = el("span", "skyline-detail-text");
                line.appendChild(text);
            }
            if (text.textContent !== (details.line ?? "")) text.textContent = details.line ?? "";
        }
        const badges = layer.querySelector<HTMLElement>(".skyline-badges");
        const chips = details.badges ?? marqueeBadges(card.overlay);
        if (badges !== null && Array.from(badges.children, chip => chip.textContent).join("\n") !== chips.join("\n")) replaceNodes(badges, chips.map(badge => el("span", "skyline-chip", badge)));
    }

    /** The card the marquee shows now, with its row. */
    shownPreview(): { readonly card: Card; readonly row: string } | undefined {
        return this.shown === undefined ? undefined : { card: this.shown.card, row: this.shown.row };
    }

    /**
     * TVFocusMarquee.preview (silo-apple 85679e7 `tvOS/Components/TVFocusMarquee.swift:779-816`): the title, meta and
     * synopsis follow focus at once with no animation (`:1249`, `:1262-1264`); only the backdrop waits.
     */
    preview(card: Card, row: string, continuing = false, featured = false): void {
        const identity = `${row}:${card.id}`;
        if (this.previewId === identity && this.shown?.card === card && this.shown.continuing === continuing && this.shown.featured === featured) {
            // hide() cancels the dwell and the backdrop rest and keeps this card. Coming back has to restore both.
            if (!this.translationArmed) this.armTranslation();
            if (!this.backdropPending()) this.showBackdrop(card, continuing, false);
            return;
        }
        // Focus owns the dwell immediately; capability/repaint callbacks must not rearm the outgoing card.
        if (this.previewId === identity) this.cancelTranslation();
        else this.leaveTranslation();
        const rowChange = this.shown?.row !== row;
        const cold = this.previewId === undefined || this.immediatePreview;
        this.previewId = identity;
        this.immediatePreview = false;
        this.draw(card, row, continuing, featured);
        this.armTranslation();
        // cancelBackdropWork: a swap still waiting for an earlier card must never land under this one.
        this.dropPendingBackdrop();
        if (cold) {
            // restImmediately: a newly shown feed paints its first backdrop on the first frame.
            this.artShown = false;
            this.showBackdrop(card, continuing, false);
            return;
        }
        const swap = (): void => this.showBackdrop(card, continuing, true);
        // restForRowChange: a scroll already under way is the gate, so the rest is skipped and the scroll holds the swap.
        if (this.rowScrolling && rowChange) {
            this.restForRowChange(swap);
            return;
        }
        this.restingBackdrop = swap;
        this.cancelRest = this.clock.schedule(() => {
            this.cancelRest = () => undefined;
            this.restingBackdrop = undefined;
            this.holdOrSwap(swap);
        }, MARQUEE_REST_MILLISECONDS);
    }

    private dropPendingBackdrop(): void {
        this.cancelRest();
        this.cancelRest = () => undefined;
        this.restingBackdrop = undefined;
        this.heldBackdrop = undefined;
    }

    private backdropPending(): boolean {
        return this.restingBackdrop !== undefined || this.heldBackdrop !== undefined;
    }

    /** updateBackdropIfReady: while a row scroll holds the backdrop, keep the swap for the hold cap. */
    private holdOrSwap(swap: () => void): void {
        if (this.rowScrolling) { this.heldBackdrop = swap; return; }
        this.heldBackdrop = undefined;
        swap();
    }

    /**
     * restForRowChange (TVFocusMarquee.swift:818-826): restart the hold cap, start the detail read without the rest,
     * and hold the swap.
     */
    private restForRowChange(swap: () => void): void {
        this.armHoldCap();
        this.rowChangeRead();
        this.holdOrSwap(swap);
    }

    /**
     * armBackdropHoldCap (TVFocusMarquee.swift:914-925). Home's band is tvOS's native ScrollView
     * (TVSkylineSectionFeed.swift:159-178), whose scroll phase stays non-idle for over a second after one move
     * (SiloTheme.swift:305-309), so Apple's swap always lands at this cap. Tizen releases at the cap as well, not when
     * its own shorter scroll settles.
     */
    private armHoldCap(): void {
        this.cancelHoldCap();
        this.cancelHoldCap = this.clock.schedule(() => {
            this.cancelHoldCap = () => undefined;
            if (!this.rowScrolling) return;
            this.rowScrolling = false;
            const swap = this.heldBackdrop;
            this.heldBackdrop = undefined;
            swap?.();
        }, MARQUEE_BACKDROP_HOLD_CAP_MILLISECONDS);
    }

    /** setBackdropDeferred(true) (TVFocusMarquee.swift:893-904): the row band started scrolling. */
    private readonly onRowScrollStart = (): void => {
        this.rowScrolling = true;
        const swap = this.restingBackdrop;
        if (swap === undefined) { this.armHoldCap(); return; }
        this.dropPendingBackdrop();
        this.restForRowChange(swap);
    };

    /** TVFocusMarquee.suspend: leaving drops every pending swap and any hold an unfinished scroll left. */
    private suspendBackdrop(): void {
        this.dropPendingBackdrop();
        this.rowScrolling = false;
        this.cancelHoldCap();
    }

    /**
     * TVSkylineBackdrop over TVRootHeroBackdrop (TVSkylineSectionFeed.swift:370-380, TVRootHeroBackdrop.swift:156-205):
     * the same artwork stays put; new artwork fades in over the old with easeInOut(0.24), except the first. The art is
     * AsyncImageView's default `.surface`: the backdrop ThumbHash until the image decodes (TVRootHeroBackdrop.swift:181-186).
     */
    private showBackdrop(card: Card, continuing: boolean, animate: boolean, retryFailed = true): void {
        // Performance Mode draws no marquee backdrop (docs/parity-decisions.md).
        if (performanceMode()) return;
        const settings = this.spoilers();
        const enrichment = this.heroEnrichment(card, continuing);
        const detailArt = enrichment.artwork;
        const seriesArt = marqueeUsesSeriesArt(card, settings);
        const sectionUrl = hidesMarqueeBackdrop(card, settings) ? undefined : artworkUrl(seriesArt ? card.seriesBackdropUrl : card.backdropUrl, this.baseUrl);
        const sectionBackdrop: HeroArtwork | undefined = sectionUrl === undefined ? undefined : { url: sectionUrl, thumbhash: seriesArt ? undefined : card.backdropThumbhash };

        const hidesPoster = hidesMarqueePoster(card, settings);
        const fallbackAspect: CoverAspect | undefined = hidesPoster || card.type === "episode" || card.posterIsEpisodeStill === true
            ? undefined
            : card.type === "audiobook"
                ? "square"
                : "poster";
        const fallbackUrl = hidesPoster
            ? undefined
            : artworkUrl((fallbackAspect !== undefined ? detailArt?.posterUrl : undefined) ?? card.posterUrl, this.baseUrl);
        const fallbackThumbhash = hidesPoster
            ? undefined
            : (fallbackAspect !== undefined && detailArt?.posterUrl !== undefined ? detailArt.posterThumbhash : card.posterThumbhash);
        const fallback: HeroArtwork | undefined = fallbackUrl === undefined ? undefined : {
            url: fallbackUrl,
            thumbhash: fallbackThumbhash,
            ...(fallbackAspect === undefined ? {} : { coverAspect: fallbackAspect }),
        };

        const enrichedUrl = detailArt?.backdropUrl === undefined
            || hidesMarqueeBackdrop({
                type: card.type,
                seriesBackdropUrl: undefined,
                ...(card.played === undefined ? {} : { played: card.played }),
                ...(card.positionSeconds === undefined ? {} : { positionSeconds: card.positionSeconds }),
                ...(detailArt.backdropIsEpisodeStill === undefined ? {} : { backdropIsEpisodeStill: detailArt.backdropIsEpisodeStill }),
            }, settings)
            ? undefined
            : artworkUrl(detailArt.backdropUrl, this.baseUrl);
        const enrichedBackdrop: HeroArtwork | undefined = enrichedUrl === undefined ? undefined : { url: enrichedUrl, thumbhash: detailArt?.backdropThumbhash };

        const resolved = resolveHeroArtwork({
            sectionBackdrop,
            fallback,
            prefersEnrichedBackdrop: (card.type === "episode" && !seriesArt) || sectionBackdrop === undefined,
            canLoadEnrichment: enrichment.canLoad,
            enrichmentState: enrichment.state,
            enrichedBackdrop,
        });
        const background = resolved?.url;
        const thumbhash = resolved?.thumbhash;
        const coverAspect = resolved?.coverAspect;

        // The direction is part of what is drawn: the placeholder bitmap fades toward the text side.
        const key = JSON.stringify([this.sharedScene, background ?? null, thumbhash ?? null, coverAspect ?? null, documentIsRightToLeft()]);
        // A failed image is not kept across previews, but in-place detail/repaint updates only swap when the resolved artwork changes.
        if (key === this.artKey && (!retryFailed || this.art?.dataset.failed === undefined)) return;
        const layer = el("div", "skyline-marquee-art");
        layer.setAttribute("aria-hidden", "true");
        const outgoing = this.art;
        const fade = animate && this.artShown && outgoing !== undefined;
        this.topScrim.hidden = background === undefined || !this.sharedScene;
        if (background !== undefined && this.sharedScene) {
            const sink: WashSink = (tints, sampled, options) => {
                if (!sampled) this.wash.show(tints, fade, options);
                else if (this.art === layer) this.wash.update(tints, options);
            };
            // The cached or ThumbHash tint comes with the swap and fades in; the tint sampled from the image replaces it as it lands, if this is still the backdrop shown.
            layer.appendChild(coverAspect === undefined
                ? heroBackdrop(background, thumbhash, this.tints, false, true, sink)
                : heroCover(background, thumbhash, coverAspect, this.tints, sink));
        } else {
            this.wash.show(undefined, fade);
        }
        if (background !== undefined && !this.sharedScene) {
            const image = el("img", "skyline-backdrop");
            image.alt = "";
            image.referrerPolicy = "no-referrer";
            image.src = background;
            image.addEventListener("error", () => image.remove());
            layer.append(image, el("div", "skyline-scrim"));
        }
        layer.querySelector("img.skyline-backdrop, img.skyline-cover-image")?.addEventListener("error", () => { layer.dataset.failed = ""; });
        for (const old of Array.from(this.marquee.querySelectorAll(".skyline-marquee-art"))) old.classList.add("skyline-outgoing");
        if (outgoing === undefined) this.marquee.prepend(layer);
        else outgoing.after(layer);
        this.art = layer;
        this.artKey = key;
        this.cancelFade();
        this.cancelFade = () => undefined;
        if (background !== undefined) this.artShown = true;
        const clear = (): void => this.removeBackdropLayers(layer);
        if (!fade) { clear(); return; }
        // An empty layer has nothing to fade in, so the outgoing art fades out instead.
        if (layer.childElementCount > 0) layer.classList.add("skyline-art-enter");
        else outgoing.classList.add("skyline-art-leave");
        this.cancelFade = this.clock.schedule(clear, MARQUEE_CROSSFADE_MILLISECONDS);
    }

    private removeBackdropLayers(keep?: HTMLElement): void {
        for (const old of this.marquee.querySelectorAll(".skyline-marquee-art")) {
            if (old === keep) continue;
            // Clearing src stops a pending download and its tint decode on load.
            for (const image of old.querySelectorAll("img")) image.removeAttribute("src");
            old.remove();
        }
    }

    /** The card gave up the marquee: its dwell stops, and so do the quiet reads of a slow translation. */
    private leaveTranslation(): void {
        this.cancelTranslation();
        this.translations?.cards.cardDidDisappear();
    }

    /** Featured cards in auto mode only, after the card has held the marquee. Rolling focus never reaches this. */
    armTranslation(): void {
        this.cancelTranslation();
        const shown = this.shown;
        const translations = this.translations;
        if (!this.marqueeOnScreen() || shown === undefined || translations === undefined) return;
        const pending = translations.cards.presentation(shown.card).pendingLanguage;
        if (marqueeTranslationRequest(shown.featured, translations.onView(), shown.card.id, pending) === undefined) return;
        const card = shown.card;
        this.translationArmed = true;
        const cancel = this.clock.schedule(() => {
            this.translationArmed = false;
            this.cancelTranslation = () => undefined;
            if (!this.marqueeOnScreen() || this.shown?.card !== card) return;
            this.translations?.cards.cardDidAppear(card);
        }, MARQUEE_TRANSLATION_DWELL_MS);
        this.cancelTranslation = () => {
            cancel();
            this.translationArmed = false;
            this.cancelTranslation = () => undefined;
        };
    }

    /** Replaces the synopsis and the status that leads the detail line, without redrawing the marquee. */
    refreshTranslation(target?: HTMLElement): void {
        const shown = this.shown;
        const layer = target ?? this.marquee.querySelector<HTMLElement>(".skyline-marquee-layer:not(.skyline-outgoing)");
        if (shown === undefined || layer === null || this.translations === undefined) return;
        const presentation = this.translations.cards.presentation(shown.card);
        let synopsis = layer.querySelector<HTMLElement>(".skyline-synopsis");
        if (hidesCardOverview(shown.card, this.spoilers())) synopsis?.remove();
        else if (presentation.overview !== undefined && presentation.overview !== "") {
            if (synopsis === null) {
                synopsis = el("p", "skyline-synopsis", presentation.overview);
                layer.querySelector(".skyline-detail-line")?.before(synopsis);
            } else synopsis.textContent = presentation.overview;
            synopsis.classList.toggle("is-translating", presentation.status?.kind === "translating");
        }
        layer.classList.toggle("skyline-translation-visible", presentation.status !== undefined);
        const line = layer.querySelector(".skyline-detail-line");
        if (line === null) return;
        let status = line.querySelector<HTMLElement>(".skyline-translation-status");
        if (presentation.status === undefined) status?.remove();
        else if (status === null) {
            status = el("span", "skyline-translation-status", presentation.status.text);
            status.dataset.translationStatus = presentation.status.kind;
            line.prepend(status);
        } else {
            status.textContent = presentation.status.text;
            status.dataset.translationStatus = presentation.status.kind;
        }
    }

    private draw(card: Card, row: string, continuing: boolean, featured = false): void {
        this.shown = { card, row, continuing, featured };
        // Apple's marquee (TVMarqueeBlock): the row name is spoken, never drawn.
        const layer = el("div", "skyline-marquee-layer");
        const title = el("h1", "skyline-title", marqueeTitle(card));
        layer.append(el("span", "skyline-row-name silo-sr-only", row), title);
        layer.appendChild(el("div", "skyline-meta-line"));
        const settings = this.spoilers();
        if (card.overview && !hidesCardOverview(card, settings)) layer.appendChild(el("p", "skyline-synopsis", card.overview));
        // Aired date and cast, and saved-file chips, come from Home's detail reads; the line keeps its space until then.
        const detailLine = el("div", "skyline-detail-line");
        detailLine.appendChild(el("span", "skyline-detail-text"));
        layer.append(detailLine, el("div", "skyline-badges"));
        this.fillDetails(layer, card, continuing);
        // `.transaction { $0.animation = nil }`: the new text replaces the old in the same frame.
        for (const old of Array.from(this.marquee.querySelectorAll(".skyline-marquee-layer"))) old.remove();
        // The previous card's logo is not in its layer until decoded, so its download is stopped here.
        this.cancelLogo();
        this.cancelLogo = () => undefined;
        this.pendingLogo?.removeAttribute("src");
        this.pendingLogo = undefined;
        this.marquee.appendChild(layer);
        // A two-line title costs the synopsis a line (Apple synopsisLineLimit).
        layer.classList.toggle("skyline-title-wrapped", title.offsetHeight > parseFloat(getComputedStyle(title).fontSize) * 1.4);
        this.refreshTranslation(layer);
        // The text title shows first; the logo replaces it only once decoded and only while title art is on.
        const logo = this.titleArt() ? artworkUrl(card.logoUrl, this.baseUrl) : undefined;
        if (logo === undefined) return;
        const load = (): void => {
            this.cancelLogo = () => undefined;
            const image = el("img", "skyline-logo");
            image.alt = title.textContent ?? "";
            image.referrerPolicy = "no-referrer";
            this.pendingLogo = image;
            onDecoded(image, () => {
                if (this.pendingLogo === image) this.pendingLogo = undefined;
                if (!this.titleArt() || !layer.isConnected) return;
                title.textContent = "";
                title.classList.add("skyline-title-logo");
                title.appendChild(image);
                layer.classList.add("skyline-title-wrapped");
            });
            image.src = logo;
        };
        // Performance Mode loads the logo once focus rests, so a run of presses decodes one logo, not one per card.
        if (performanceMode()) this.cancelLogo = this.clock.schedule(() => { if (layer.isConnected) load(); }, MARQUEE_REST_MILLISECONDS);
        else load();
    }

    /**
     * TVMainTabView.anchoredPanel (silo-apple 7e478b2 `tvOS/Navigation/TVMainTabView.swift:622-633`): a closing panel
     * fades and shrinks to 0.96 toward its anchor over easeOut(0.12); the sign-out confirmation fades over easeOut(0.2)
     * (`Components/AccountRemovalConfirmation.swift:31,34`). Reduce Motion snaps it away.
     */
    private leave(): void {
        if (!this.visible || this.selector.hidden || reducedMotion()) return;
        const panel = this.selector.getBoundingClientRect();
        // The live order, scrim first: copies share z-index 6, so their order is their stacking.
        const live = [this.scrim, this.selector, this.flyout].filter(node => !node.hidden);
        const ghosts = live.map(node => {
            const ghost = node.cloneNode(true) as HTMLElement;
            // The copy keeps its look but answers to none of the live panel's names, ids or focus keys.
            for (const part of [ghost, ...Array.from(ghost.querySelectorAll<HTMLElement>("*"))]) {
                part.removeAttribute("id");
                part.removeAttribute("data-focus");
            }
            ghost.classList.replace("skyline-selector", "skyline-selector-leaving");
            ghost.classList.replace("skyline-flyout", "skyline-flyout-leaving");
            ghost.classList.replace("skyline-dropdown-scrim", "skyline-dropdown-scrim-leaving");
            ghost.classList.add("skyline-panel-leaving");
            if (node === this.flyout) {
                // One scale for the whole cascade: the flyout shrinks toward the same anchor point as level 1.
                const flyout = node.getBoundingClientRect();
                ghost.style.transformOrigin = `${panel.left + this.panelOrigin - flyout.left}px ${panel.top - flyout.top}px`;
            }
            return ghost;
        });
        this.leaving.append(...ghosts);
        // cloneNode drops scroll state: a scrolled library list fades from the rows on screen.
        ghosts.forEach((ghost, index) => {
            ghost.scrollTop = live[index]?.scrollTop ?? 0;
            const list = ghost.querySelector<HTMLElement>(".skyline-menu-list");
            if (list !== null) list.scrollTop = live[index]?.querySelector(".skyline-menu-list")?.scrollTop ?? 0;
        });
        const timer = window.setTimeout(() => { for (const ghost of ghosts) ghost.remove(); }, PANEL_LEAVE_MILLISECONDS);
        this.clearLeaving = () => {
            window.clearTimeout(timer);
            this.leaving.replaceChildren();
        };
    }

    /** `panelTransitionAnchorX` (TVMainTabView.swift:683-694): the panel grows from under its anchor's centre, at its top edge. */
    private anchorOrigin(anchor: HTMLElement | DOMRect, leftPx?: number, widthPx?: number): void {
        const rect = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor;
        // offsetLeft is the untransformed position, so the 0.96 start frame does not skew it.
        const panelLeft = leftPx ?? this.selector.offsetLeft;
        const panelWidth = widthPx ?? this.selector.offsetWidth;
        this.panelOrigin = Math.min(Math.max(rect.left + rect.width / 2 - panelLeft, 0), panelWidth);
        this.selector.style.transformOrigin = `${this.panelOrigin}px 0px`;
    }

    private close(fade = true): void {
        if (this.selector.hidden && this.flyout.hidden && this.scrim.hidden && this.panelAnchor === undefined && !this.profileOpen && !this.confirmation && this.panel.length === 0) {
            this.cancelDwell();
            this.cancelFlyout();
            return;
        }
        if (fade) this.leave();
        this.cancelDwell();
        this.cancelFlyout();
        this.flyout.hidden = true;
        this.flyoutItems = [];
        this.flyoutItem = undefined;
        this.libraryRow = undefined;
        this.panelTab = undefined;
        this.panelLibrary = undefined;
        this.panelAnchor = undefined;
        this.confirmation = false;
        this.selector.removeAttribute("data-confirmation");
        this.scrim.removeAttribute("data-confirmation");
        this.selector.removeAttribute("aria-modal");
        this.selector.removeAttribute("aria-label");
        this.selector.removeAttribute("data-menu-kind");
        this.selector.setAttribute("role", "menu");
        this.selector.style.top = "";
        this.selector.style.transformOrigin = "";
        this.flyout.style.top = "";
        this.flyout.style.left = "";
        this.profileOpen = false;
        this.selector.hidden = true;
        this.scrim.hidden = true;
        this.panel = [];
        this.updateChrome();
        this.update(this.libraries);
    }

    /** TVMainTabView.exitPanelToContent (silo-apple b4e4855e TVMainTabView.swift:1307-1315): close the menu and hand focus to page content. */
    private exitPanelToContent(): void {
        this.close();
        this.refresh();
    }

    /** TVMainTabView.leavePanelForAnchor(closing: false) (silo-apple b4e4855e TVMainTabView.swift:1192-1225):
     *  Up past row 0 returns focus to the top-bar anchor while keeping the dropdown (and flyout) open as preview. */
    private leavePanelForPreview(): void {
        const anchorKey = this.panelAnchor;
        if (anchorKey === undefined || this.selector.hidden) { this.back(); return; }
        this.cancelDwell();
        this.cancelFlyout();
        this.items.find(item => item.key === anchorKey)?.element.focus({ preventScroll: true });
        this.updateChrome();
    }

    private back(): boolean {
        if (!this.selector.hidden) {
            const type = this.panelAnchor;
            this.close();
            this.dismissedAnchor = type;
            this.refresh({ zone: "nav", key: type ?? this.selected });
        } else if (!this.nav.contains(document.activeElement)) {
            this.items.find((item) => item.key === this.selected)?.element.focus({ preventScroll: true });
        } else if (this.selected !== "home") this.commit("home", undefined, true);
        // handleExitPress (TVTopMenuBar.swift:643-656): on Home, Back from any other bar element returns to the Home tab first.
        else if (document.activeElement !== this.items.find(item => item.key === "home")?.element) this.items.find(item => item.key === "home")?.element.focus({ preventScroll: true });
        else return false;
        return true;
    }

    private updateChrome(): void {
        const open = !this.selector.hidden;
        this.nav.classList.toggle("skyline-muted", !open && !this.nav.contains(document.activeElement));
        const anchor = this.panelAnchor;
        for (const item of this.items) {
            if (!item.element.hasAttribute("aria-haspopup")) continue;
            const expanded = String(open && item.key === anchor);
            if (item.element.getAttribute("aria-expanded") !== expanded) item.element.setAttribute("aria-expanded", expanded);
        }
    }

    private readonly onFocus = (event: FocusEvent): void => {
        if (!this.visible) return;
        this.updateChrome();
        const row = this.panel.find((candidate) => candidate.element === event.target);
        if (row !== undefined) {
            if (this.profileOpen || !row.key.startsWith("library:")) return;
            this.cancelFlyout();
            if (this.libraryRow === row && !this.flyout.hidden) {
                this.positionFlyout();
                return;
            }
            this.cancelFlyout = this.clock.schedule(() => this.showFlyout(row), FLYOUT_FOLLOW_MILLISECONDS);
            return;
        }
        const item = this.items.find((candidate) => candidate.element === event.target);
        if (item === undefined) {
            this.cancelDwell();
            this.dismissedAnchor = undefined;
            // enterContentFromBar (TVMainTabView.swift:955-958): focus leaving the bar for the page closes a passive panel
            // (`!panelHasFocus`), so a dwell that opened just before a late load cannot stay over the content. A panel the
            // viewer entered, or one rebuilding its rows, never loses focus from the bar, so it stays.
            const from = event.relatedTarget instanceof Node ? event.relatedTarget : null;
            if (!this.selector.hidden && !this.confirmation && this.nav.contains(from)) {
                this.close();
                // FocusHost keeps the focused card; this only drops the closed panel's zones, outside the render that moved focus.
                queueMicrotask(() => { if (this.visible && this.selector.hidden) this.refresh(); });
            }
            return;
        }
        for (const tab of this.items) {
            if (tab.element.hasAttribute("data-selection-motion")) tab.element.removeAttribute("data-selection-motion");
        }
        const wasOpen = !this.selector.hidden && !this.confirmation;
        // TVMainTabView.handleFocusReturnedFromPanel (silo-apple b4e4855e TVMainTabView.swift:1214-1225):
        // returning to this open panel's own anchor keeps it showing as a passive preview.
        if (wasOpen && item.key === this.panelAnchor) {
            this.cancelDwell();
            this.cancelFlyout();
            this.updateChrome();
            return;
        }
        if (this.roots.contains(item.element)) {
            const rowRect = this.roots.getBoundingClientRect();
            const rect = item.element.getBoundingClientRect();
            const delta = rect.left < rowRect.left ? rect.left - rowRect.left : rect.right > rowRect.right ? rect.right - rowRect.right : 0;
            if (delta !== 0) this.scroll.move(this.roots, this.roots.scrollLeft + delta, 0);
        }
        if (wasOpen) {
            // TVTopMenuBar.scheduleDwell (silo-apple b4e4855e TVTopMenuBar.swift:776-786): while a panel is open,
            // moving sideways to another panel-bearing item replaces it immediately (0 ms); otherwise close it now.
            this.dismissedAnchor = undefined;
            if (item.key === "profiles") { this.openProfile(); return; }
            if (item.element.hasAttribute("aria-haspopup")) { this.openRootPanel(item); return; }
            this.close();
            this.refresh({ zone: "nav", key: item.key });
            return;
        }
        if (this.dismissedAnchor === item.key) return;
        this.dismissedAnchor = undefined;
        if (item.key === "profiles") {
            this.cancelDwell = this.clock.schedule(() => {
                if (document.activeElement === item.element && this.visible) this.openProfile();
            }, DWELL_MILLISECONDS);
            return;
        }
        if (!item.element.hasAttribute("aria-haspopup")) return;
        this.cancelDwell = this.clock.schedule(() => {
            if (document.activeElement !== item.element || !this.visible) return;
            this.openRootPanel(item);
        }, DWELL_MILLISECONDS);
    };

    private menuItem(key: string, title: string, action: () => void, icon = key): FocusItem {
        const item = actionButton(key, title, () => { if (this.visible) action(); });
        item.element.classList.add("skyline-menu-item");
        item.element.replaceChildren(menuIcon(icon), el("span", "skyline-menu-label", title));
        item.element.setAttribute("role", "menuitem");
        return item;
    }

    private renderPanel(): void {
        const rows = this.panel.map(item => item.element);
        // TVCascadeSelector.swift:225-236, :285-296 & TVTopMenuBar.swift:1066-1096 (silo-apple b4e4855e):
        // library pickers and For You omit any visible header; spoken names stay on aria-label.
        if (rows.length <= LIBRARY_LIST_MAX_ROWS || rows[0]?.getAttribute("role") !== "menuitemradio") {
            replaceNodes(this.selector, rows);
            return;
        }
        const list = el("div", "skyline-menu-list");
        list.setAttribute("role", "group");
        list.append(...rows);
        replaceNodes(this.selector, [list]);
    }

    /** TVCascadeSelector.scrollFocusedLibrary: a scrolling list keeps the focused row in the middle. */
    private focusPanelRow(row: FocusItem | undefined): void {
        if (row === undefined) return;
        row.element.focus({ preventScroll: true });
        const list = row.element.closest<HTMLElement>(".skyline-menu-list");
        if (list === null) return;
        const centred = row.element.offsetTop - (list.clientHeight - row.element.offsetHeight) / 2;
        this.scroll.move(list, 0, Math.min(list.scrollHeight - list.clientHeight, Math.max(0, centred)));
    }

    private openRootPanel(item: FocusItem): void {
        this.close();
        const live = this.items.find(candidate => candidate.key === item.key) ?? item;
        this.panelAnchor = live.key;
        this.selector.setAttribute("data-menu-kind", live.key === "for_you" ? "for_you" : "library");
        let spoken: string;
        if (live.key === "for_you") {
            spoken = translate("menu.forYou.spoken");
            const personal = this.profiles.personal;
            this.panel = personal === undefined ? [] : (["watchlist", "favorites"] as const).map(source => this.menuItem(source, translate(PERSONAL_MENU_TITLES[source]), () => { this.close(); personal(source); }));
            this.panel.push(this.menuItem("recommendations", translate("forYou.recommendations"), () => this.commit("for_you"), "Recommended"));
            // bookmark.fill, heart.fill and sparkles are solid glyphs (TVTopMenuBar.swift:1034-1037).
            for (const row of this.panel) row.element.querySelector("svg")?.setAttribute("fill", "currentColor");
        } else {
            const shortcut = this.libraries.find(library => live.key === `library:${library.id}`);
            const type = live.key === "music" ? "music" : live.key === "audiobooks" || shortcut?.type === "audiobooks" ? "audiobooks" : live.key === "series" || shortcut?.type === "series" ? "series" : "movies";
            this.panelTab = type;
            this.panelLibrary = shortcut;
            const libraries = this.forType(type);
            const single = shortcut ?? (libraries.length === 1 ? libraries[0] : undefined);
            // TVCascadeSelector: a library list is spoken by its type, a single library's section list by the library.
            spoken = single === undefined ? translate(LIBRARIES_SPOKEN[type]) : translate("menu.cascade.sectionsSpoken", { library: single.name });
            this.panel = single === undefined ? libraries.map(library => {
                // TVCascadeSelector.swift:262-270, :525 & TVMainTabView.swift:925, :1337 (silo-apple b4e4855e):
                // selecting a library row commits that scope and resets its pill to Recommended.
                const current = library.id === this.scope(type)?.id;
                const row = this.menuItem(`library:${library.id}`, library.name, () => this.commit({ ...library, type }, "Recommended"), library.type === "mixed" ? "mixed" : type);
                row.element.appendChild(trailingIcon(current));
                row.element.setAttribute("role", "menuitemradio");
                row.element.setAttribute("aria-checked", String(current));
                return row;
            }) : this.modeItems(single, type);
        }
        this.positionRootPanel(live);
        this.renderPanel();
        this.selector.setAttribute("aria-label", spoken);
        this.selector.hidden = false;
        this.updateChrome();
        // TVCascadeSelector.swift:126, :142, :165-170 (silo-apple b4e4855e): show the sections flyout immediately
        // alongside multi-library pickers (even in preview), anchored to the active or first library.
        const multiLibrary = this.panel[0]?.element.getAttribute("role") === "menuitemradio";
        if (multiLibrary) {
            const current = this.panelTab === undefined ? undefined : this.scope(this.panelTab);
            const anchorRow = this.panel.find(row => row.key === `library:${current?.id}`) ?? this.panel[0];
            if (anchorRow !== undefined) { this.showFlyout(anchorRow); return; }
        }
        this.refresh();
    }

    private positionRootPanel(item: FocusItem): void {
        const anchor = item.element.getBoundingClientRect();
        // TVMainTabView.swift:800-806, :868-878 (silo-apple b4e4855e): multi-library cascades reserve
        // 460 + 18 + 300 = 778 px inside the 88 px safe area so the flyout never clips or overlaps level 1.
        const multiLibrary = this.panel[0]?.element.getAttribute("role") === "menuitemradio";
        const rtl = documentIsRightToLeft();
        const minLeft = multiLibrary && rtl ? 88 + 300 + 18 : 88;
        const maxLeft = multiLibrary && !rtl ? 1920 - 88 - (460 + 18 + 300) : 1920 - 88 - 460;
        const leftPx = Math.round(Math.max(minLeft, Math.min(maxLeft, anchor.left + anchor.width / 2 - 230)));
        this.selector.style.left = `${leftPx}px`;
        this.selector.style.right = "auto";
        this.anchorOrigin(anchor, leftPx, 460);
        if (!this.flyout.hidden) this.positionFlyout();
    }

    private readonly onKey = (event: KeyboardEvent): void => {
        if (!this.visible) return;
        const key = remoteKey(event);
        const anchor = this.items.find(item => item.element === document.activeElement);
        if (key === "down" && anchor?.element.hasAttribute("aria-haspopup")) {
            // TVTopMenuBar.swift:296, :723 & TVMainTabView.swift:1067-1080 (silo-apple b4e4855e):
            // Down on any menu-bearing bar element (including the avatar after Back) always opens and enters its menu.
            event.preventDefault();
            this.cancelDwell();
            this.dismissedAnchor = undefined;
            // enterOpenPanel (TVMainTabView.swift:845-853): a panel the dwell already opened is entered, not reopened.
            if (this.selector.hidden || this.panelAnchor !== anchor.key) {
                if (anchor.key === "profiles") this.openProfile();
                else this.openRootPanel(anchor);
            }
            const current = this.panelTab === undefined ? undefined : this.scope(this.panelTab);
            this.focusPanelRow(this.panel.find(item => item.key === `library:${current?.id}`) ?? this.panel[0]);
            return;
        }
        if (this.confirmation && (key === "up" || key === "down")) { event.preventDefault(); return; }
        const flyoutIndex = this.flyoutItems.findIndex((row) => row.element === document.activeElement);
        if (flyoutIndex >= 0) {
            if (key === "left") {
                event.preventDefault();
                this.libraryRow?.element.focus({ preventScroll: true });
                return;
            }
            if (key === "right") {
                event.preventDefault();
                return;
            }
            if (key === "up") {
                event.preventDefault();
                if (flyoutIndex === 0) this.leavePanelForPreview();
                else this.flyoutItems[flyoutIndex - 1]?.element.focus({ preventScroll: true });
                return;
            }
            if (key === "down") {
                event.preventDefault();
                if (flyoutIndex === this.flyoutItems.length - 1) this.exitPanelToContent();
                else this.flyoutItems[flyoutIndex + 1]?.element.focus({ preventScroll: true });
                return;
            }
        }
        const index = this.panel.findIndex((row) => row.element === document.activeElement);
        if (index === 0 && key === "up" && !this.confirmation) {
            event.preventDefault();
            this.leavePanelForPreview();
            return;
        }
        // TVCascadeSelector.swift:515-541 & TVTopMenuBar.swift:1091-1094 (silo-apple b4e4855e):
        // Down past the last row of a library cascade or For You exits to content; TVProfileDropdown stays in the menu.
        if (index === this.panel.length - 1 && index >= 0 && key === "down" && !this.profileOpen && !this.confirmation) {
            event.preventDefault();
            this.exitPanelToContent();
            return;
        }
        if (index >= 0 && (key === "down" || key === "up")) {
            event.preventDefault();
            this.focusPanelRow(this.panel[Math.max(0, Math.min(this.panel.length - 1, index + (key === "down" ? 1 : -1)))]);
            return;
        }
        if (index >= 0 && key === "right" && !this.confirmation) {
            event.preventDefault();
            const row = this.panel[index];
            if (this.profileOpen || !row?.key.startsWith("library:")) return;
            if (row !== undefined) this.showFlyout(row);
            this.flyoutItem?.element.focus({ preventScroll: true });
            return;
        }
        const back = key === "back";
        if (back && this.selector.hidden && this.routeBack !== undefined) {
            event.preventDefault();
            if (this.routeBack() === false) this.back();
        } else if (back && (!this.selector.hidden || (this.selected !== "search" && !(this.selected === "home" && anchor?.key === "home")))) {
            event.preventDefault();
            this.back();
        } else if (key === "down" && !this.selector.hidden && this.nav.contains(document.activeElement)) {
            event.preventDefault();
            const current = this.panelTab === undefined ? undefined : this.scope(this.panelTab);
            this.focusPanelRow(this.panel.find((item) => item.key === `library:${current?.id}`) ?? this.panel[0]);
        }
    };

    destroy(): void {
        this.hide();
        this.cancelTranslation();
        this.cancelFade();
        this.cancelLogo();
        this.scroll.stop();
        this.container.removeEventListener("focusin", this.onFocus);
        document.removeEventListener(PERFORMANCE_MODE_CHANGE, this.onPerformanceMode);
        window.removeEventListener("resize", this.onResize);
        this.container.removeEventListener("keydown", this.onKey, true);
        this.scopes.clear();
    }
    private cancelFade = (): void => undefined;

    /** Performance Mode skipped the backdrop while it was on, so turning it off draws the art for the card shown now. */
    private readonly onPerformanceMode = (): void => {
        this.dropPendingBackdrop();
        if (performanceMode()) {
            this.cancelFade();
            this.removeBackdropLayers();
            this.art = undefined;
            this.artKey = undefined;
            this.artShown = false;
            this.topScrim.hidden = true;
            this.wash.clear();
            return;
        }
        const shown = this.shown;
        if (shown === undefined || !this.marqueeOnScreen()) return;
        this.showBackdrop(shown.card, shown.continuing, false);
    };

    /** The marquee the dwell was armed for is still the one on screen. */
    private marqueeOnScreen(): boolean {
        return this.visible && this.marqueeShown && this.marquee.isConnected;
    }

    /** Rebuilds the open profile menu if the profile row changed after an open-time refresh (TVMainTabView.swift:1001-1010). */
    refreshProfileMenu(): void {
        if (!this.profileOpen || this.selector.hidden || this.confirmation) return;
        const singleProfile = this.profiles.profileCount?.() === 1;
        const profileLimit = this.profiles.profileLimit?.();
        const expectedKey = singleProfile && profileLimit !== undefined && profileLimit <= 1
            ? undefined
            : this.profiles.addProfile !== undefined && singleProfile ? "add-profile" : "switch-profile";
        const currentKey = this.panel.find(item => item.key === "add-profile" || item.key === "switch-profile")?.key;
        if (expectedKey !== currentKey) this.rebuildProfile();
    }

    /** A row appearing or going while the menu is open replaces every row, so focus returns to the row it was on. */
    private rebuildProfile(): void {
        const focusedKey = this.panel.find(item => item.element === document.activeElement)?.key;
        this.openProfile(false, false, focusedKey);
    }

    /**
     * The dwell opens a passive preview with focus left on the avatar (silo-apple 5780c84 `TVMainTabView.swift:802-831`);
     * Select opens the menu and enters its first row, also when the dwell already opened it (`:835-853`).
     */
    private openProfile(enter = false, fade = true, preserveKey?: string): void {
        if (!this.visible) return;
        const alreadyOpen = this.profileOpen && !this.selector.hidden;
        if (fade && alreadyOpen) {
            if (enter) this.panel[0]?.element.focus({ preventScroll: true });
            return;
        }
        const openingFresh = preserveKey === undefined && !alreadyOpen;
        const held = preserveKey !== undefined && heldSelect()?.element === document.activeElement ? heldSelect() : undefined;
        this.close(fade);
        this.profileOpen = true;
        this.panelAnchor = "profiles";
        this.selector.setAttribute("data-menu-kind", "profile");
        this.selector.setAttribute("aria-label", translate("menu.profileMenu.label"));
        // TVProfileDropdown.panel (TVTopMenuBar.swift:1185-1215): History, Requests and Watch Party above the divider;
        // Settings, the profile row, Change Account and Sign Out below it.
        const above: FocusItem[] = [];
        const personal = this.profiles.personal;
        if (personal !== undefined) above.push(this.menuItem("history", translate(PERSONAL_MENU_TITLES.history), () => { this.close(); personal("history"); }));
        const requests = this.profiles.requests;
        if (this.requestsEnabled && requests !== undefined) above.push(this.menuItem("requests", translate("menu.requests"), () => { this.close(); requests(); }));
        const watchParty = this.profiles.watchParty;
        if (this.watchPartyEnabled && watchParty !== undefined) above.push(this.menuItem("watch-party", translate(this.watchPartyEngaged ? "watchParty.menu.return" : "watchParty.menu.open"), () => { this.close(); watchParty(); }));
        const notifications = this.profiles.notifications;
        if (this.notificationsCount !== undefined && notifications) {
            const row = this.menuItem("notifications", "Notifications", () => { this.close(); notifications(); });
            if (this.notificationsCount > 0) {
                row.element.append(el("span", "inbox-badge", String(this.notificationsCount)));
                row.element.setAttribute("aria-label", `Notifications, ${this.notificationsCount} unread`);
            }
            above.push(row);
        }
        const below: FocusItem[] = [];
        const settings = this.profiles.settings;
        if (settings !== undefined) below.push(this.menuItem("settings", translate("menu.settings"), () => { this.close(); settings(); }));
        // ProfileMenuRow.row (silo-apple b4e4855e Components/ProfileMenuRow.swift:22-53): one cached profile offers Add Profile with person.fill.badge.plus.
        const addProfile = this.profiles.addProfile;
        const singleProfile = this.profiles.profileCount?.() === 1;
        const profileLimit = this.profiles.profileLimit?.();
        if (!singleProfile || profileLimit === undefined || profileLimit > 1) {
            below.push(addProfile !== undefined && singleProfile
                ? this.menuItem("add-profile", translate("menu.addProfile"), addProfile, "add-profile")
                : this.menuItem("switch-profile", translate("menu.switchProfile"), this.profiles.switchProfile));
        }
        const switchServer = this.profiles.switchServer;
        if (switchServer !== undefined) below.push(this.menuItem("switch-server", translate("menu.changeAccount"), switchServer));
        if (this.profiles.signOut !== undefined) {
            const item = this.menuItem("signout", translate("menu.signOut"), () => this.confirmSignOut());
            item.element.classList.add("skyline-destructive");
            below.push(item);
        }
        this.panel = [...above, ...below];
        for (const item of this.panel) item.element.setAttribute("role", "menuitem");
        const header = el("div", "skyline-profile-header");
        const labels = el("div", "skyline-profile-labels");
        // TVTopMenuBar.swift:1325-1350 & TVMainTabView.swift:1023-1030 (silo-apple b4e4855e):
        // 52 pt avatar, normal-case server line ("<server> · <username>" when >1 account exists on this server).
        const serverDisplay = this.profiles.serverName?.() ?? new URL(this.baseUrl).host;
        const serverLine = this.profiles.multiAccountOnServer?.() && this.profiles.accountName
            ? `${serverDisplay} · ${this.profiles.accountName}`
            : serverDisplay;
        labels.append(el("div", "skyline-profile-title", this.profiles.name), el("div", "skyline-profile-server", serverLine));
        header.append(profileMenuAvatar(this.profiles.name, this.avatarReference, this.avatarText, this.baseUrl, 52), labels);
        replaceNodes(this.selector, [header, ...above.map(item => item.element), el("div", "skyline-menu-divider"), ...below.map(item => item.element)]);
        // Read avatar bounds before showing the panel so `anchorOrigin` avoids a forced layout read.
        const profileAnchor = this.items.find(item => item.key === "profiles")?.element;
        const avatarRect = profileAnchor?.getBoundingClientRect();
        // The profile button ends the bar, which is the left edge in a right-to-left layout.
        const rightToLeft = documentIsRightToLeft();
        const profileLeftPx = rightToLeft ? 88 : Math.round((window.innerWidth || 1920) - 88 - 460);
        this.selector.style.left = rightToLeft ? "88px" : "auto";
        this.selector.style.right = rightToLeft ? "auto" : "88px";
        this.selector.hidden = false;
        this.anchorOrigin(avatarRect ?? this.selector, avatarRect !== undefined ? profileLeftPx : undefined, 460);
        this.scrim.hidden = true;
        this.updateChrome();
        this.refresh(preserveKey === undefined ? undefined : { zone: "selector", key: preserveKey });
        if (held !== undefined && preserveKey !== undefined) {
            const replacement = this.panel.find(item => item.key === preserveKey)?.element;
            if (replacement !== undefined && replacement === document.activeElement) moveSelect(held, replacement);
        }
        if (enter) this.panel[0]?.element.focus({ preventScroll: true });
        if (openingFresh) this.profiles.onOpen?.();
    }

    private confirmSignOut(): void {
        const signOut = this.profiles.signOut;
        if (signOut === undefined) return;
        this.close();
        this.confirmation = true;
        this.panelAnchor = "profiles";
        this.selector.setAttribute("role", "alertdialog");
        this.selector.setAttribute("aria-modal", "true");
        this.selector.setAttribute("aria-label", translate("menu.signOut"));
        this.selector.setAttribute("data-confirmation", "true");
        this.scrim.setAttribute("data-confirmation", "true");
        this.scrim.hidden = false;
        this.panel = [actionButton("cancel-signout", translate("common.cancel"), () => this.back()), actionButton("confirm-signout", translate("shell.signOut.confirm"), () => { if (!this.visible || !this.confirmation) return; this.close(); signOut(); })];
        this.panel[1]?.element.classList.add("skyline-destructive");
        const header = el("div", "skyline-confirm-header");
        const copy = signOutConfirmationCopy(this.profiles.accountName, this.profiles.serverName?.(), this.profiles.lastAccount === true);
        header.append(el("h2", "skyline-confirm-title", copy.title), el("p", "skyline-confirm-message", copy.message));
        const actions = el("div", "skyline-confirm-actions");
        actions.append(...this.panel.map(item => item.element));
        replaceNodes(this.selector, [header, actions]);
        this.selector.style.left = "50%";
        this.selector.style.right = "auto";
        this.selector.style.top = "50%";
        this.selector.hidden = false;
        this.updateChrome();
        this.refresh();
        this.panel[0]?.element.focus({ preventScroll: true });
    }

    private modeItems(library: UserLibrary, type: VideoTab): FocusItem[] {
        // tvOS lists them in TVLibraryPill case order (TVLibraryPillRow.swift:11-17); legacy filters stay within Browse.
        return (["Recommended", "Browse", "Collections"] as const).map(mode => {
            const item = this.menuItem(`section:${mode === "Browse" ? "browse" : mode}`, translate(MODE_TITLES[mode]), () => this.commit(this.panelAnchor === `library:${library.id}` ? library : { ...library, type }, mode), mode);
            item.element.setAttribute("role", "menuitem");
            return item;
        });
    }

    private showFlyout(row: FocusItem): void {
        this.cancelFlyout();
        if (this.selector.hidden || this.panelTab === undefined) return;
        const library = this.libraries.find((candidate) => `library:${candidate.id}` === row.key);
        if (library === undefined) return;
        this.libraryRow = row;
        this.flyoutItems = this.modeItems(library, this.panelTab);
        this.flyoutItem = this.flyoutItems[0];
        this.flyout.dataset.library = library.id;
        replaceNodes(this.flyout, this.flyoutItems.map(item => item.element));
        this.flyout.hidden = false;
        this.positionFlyout();
        this.refresh();
    }

    private positionFlyout(): void {
        // Use untransformed offset geometry so the 120 ms open scale(0.96) animation never skews flyout placement.
        // The sections open beside the library on its trailing side: the left, when the layout is mirrored.
        const panelLeft = this.selector.offsetLeft;
        const panelTop = this.selector.offsetTop;
        const panelRight = panelLeft + this.selector.offsetWidth;
        const flyoutWidth = this.flyout.offsetWidth;
        this.flyout.style.left = `${documentIsRightToLeft() ? Math.max(88, Math.round(panelLeft - 18 - flyoutWidth)) : Math.min(1920 - 88 - flyoutWidth, Math.round(panelRight + 18))}px`;
        const row = this.libraryRow;
        if (row === undefined) return;
        // TVCascadeSelector.swift:153-220 (silo-apple b4e4855e): align the first section row's vertical center
        // with the anchored library row's vertical center (clamped to the level-1 panel top and viewport bottom).
        const list = row.element.closest<HTMLElement>(".skyline-menu-list");
        let rowCenter: number;
        if (list !== null) {
            const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
            const centred = Math.min(maxScroll, Math.max(0, row.element.offsetTop - (list.clientHeight - row.element.offsetHeight) / 2));
            rowCenter = panelTop + list.offsetTop + (row.element.offsetTop - centred) + row.element.offsetHeight / 2;
        } else {
            rowCenter = panelTop + row.element.offsetTop + row.element.offsetHeight / 2;
        }
        const first = this.flyoutItems[0]?.element;
        const firstCenter = first === undefined ? 0 : first.offsetTop + first.offsetHeight / 2;
        const maxTop = Math.max(panelTop, 1080 - this.flyout.offsetHeight - 20);
        const top = Math.min(maxTop, Math.max(panelTop, Math.round(rowCenter - firstCenter)));
        this.flyout.style.top = `${top}px`;
    }
}
