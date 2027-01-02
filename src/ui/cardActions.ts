// Apple's card long-press menu: TVCardMenu + TVActionPopoverMenu
// (silo-apple b4e4855e: tvOS/Components/TVActionMenu.swift, tvOS/Screens/Detail/TVActionPopoverMenu.swift,
// Components/MediaCard.swift:122-151,570-620; EpisodeThumbCard.swift:366-416; tvOS/Screens/Detail/TVEpisodeRail.swift:614-688).
// Rows follow MediaStateMenuItems order, while episode rails show Watch state (detail.more.markEpisode*) then Favorites
// and Watchlist. Failures show home.updateFailed on Home and MediaActionFeedback ("Couldn't Update Item" / "Your change
// wasn't saved. Please try again.") elsewhere.

import { detailOperations, type HomeDismissal, type PersonalAction } from "../api/detailOperations.ts";
import type { Card } from "../contracts/v2/catalog.ts";
import type { NativeSession } from "../session/session.ts";
import { markEnglishOnly } from "../i18n/direction.ts";
import { translate } from "../i18n/translate.ts";
import { MENU_OPEN_CLASS, placePopover, popoverIcon, popoverRowButton, type PopoverSymbol } from "./actionPopover.ts";
import { centredDialog } from "./confirmationDialog.ts";
import { remoteKey } from "./keys.ts";
import { el } from "./screen.ts";
import { CardFlags } from "./cardFlags.ts";
import { NotInterestedStore } from "./notInterestedStore.ts";
import { heldSelect, listenSelectRelease, moveSelect, releasedSelect, swallowSelect } from "./selectRelease.ts";

/** What the opener knows about the card. A missing flag offers no action. */
export type MenuCard = Pick<Card, "id" | "title" | "type"> & Partial<Pick<Card, "played" | "favorite" | "watchlist" | "notInterested" | "seriesId">> & {
    /** A Details season pill, whose menu is Apple's season-only Mark Season Watched or Unwatched. */
    readonly seasonPill?: boolean;
};

export interface CardMenuOptions {
    /** Home's Continue Watching and Next Up rows offer Remove (SectionRow.offersHomeDismissal). */
    readonly dismissal?: HomeDismissal | undefined;
    /** Home injects its watched handler into every row and localizes its update failure alert (`home.updateFailed`). */
    readonly home?: boolean | undefined;
    /** Non-Home SectionRow shelf (For You, Library Recommended): opens from row state, uses generic alert. */
    readonly sectionRow?: boolean | undefined;
    /** Series/season TVEpisodeRail card: localized watched, favorite, and watchlist rows only (silo-apple#1253). */
    readonly episodeRail?: boolean | undefined;
    /** The standalone season page uses the ordinary card labels. */
    readonly seasonEpisode?: boolean;
    /** A wide still in a thumbnail row: Apple draws it as EpisodeThumbCard, whose menu has no Not Interested row. */
    readonly wide?: boolean | undefined;
}

export interface CardActionsHost {
    readonly episodeRead?: (id: string) => boolean;
    /** A change was applied; reread what shows it. `watched` is true for a landed watched change. */
    readonly applied: (id: string, watched: boolean) => void;
    /** The server accepted a new Not interested mark; drop the title from the rows that suggest it before the reread, as HomeViewModel.removeNotInterested does. */
    readonly markedNotInterested?: (card: MenuCard) => void;
    /** A Home dismissal was accepted; drop the card from the playback rows before the reread, as HomeViewModel does. */
    readonly dismissed?: (card: MenuCard) => void;
    /** The menu or alert took the screen; remember where focus returns. */
    readonly opened: () => void;
    /** The menu or alert closed; return focus. */
    readonly closed: () => void;
    /** A personal change from Details is still on its way; the menu's changes wait for it, as they did before. */
    readonly pendingElsewhere?: () => boolean;
    /** Whether an alert may take the screen now: not during playback, Settings or another menu. A refused alert waits. */
    readonly canAlert?: () => boolean;
}

type Row = { readonly key: string; readonly label: string; readonly icon: PopoverSymbol; readonly destructive?: boolean; readonly run: () => void };

export function cardActionIcon(symbol: PopoverSymbol): HTMLElement {
    return popoverIcon(symbol, "card-menu-icon");
}

export class CardActions {
    private panel: HTMLElement | undefined;
    private list: HTMLElement | undefined;
    private rows: HTMLButtonElement[] = [];
    private listening = false;
    /** The anchor card whose focus highlight stays visible while its popover owns focus (`isTVMenuOpen`). */
    private anchor: HTMLElement | undefined;
    /** A failure that arrived while the alert could not show; it shows once the screen is free. */
    private deferredAlert: { readonly home: boolean } | undefined;
    /** The open menu, so a change landing behind it can redraw its rows. */
    private shown: { readonly card: MenuCard; readonly options: CardMenuOptions; readonly anchor: HTMLElement | undefined; readonly source: MenuCard } | undefined;
    readonly flags = new CardFlags();
    private readonly acceptedMark = new WeakMap<MenuCard, boolean>();
    private readonly writes = new Map<string, AbortController>();
    private readonly container: HTMLElement;
    private readonly session: NativeSession;
    private readonly host: CardActionsHost;
    private readonly stopAuthority: () => void;

    private readonly notInterested: NotInterestedStore;
    /** The store's stamp when the open menu's card was taken, so a write answered while the menu is open reconciles its state. */
    private shownStamp = 0;
    private stopNotInterested: (() => void) | undefined;

    constructor(container: HTMLElement, session: NativeSession, notInterested: NotInterestedStore, host: CardActionsHost) {
        this.notInterested = notInterested;
        this.container = container;
        this.session = session;
        this.host = host;
        // A change sent for one profile must not land on, or alert over, the next.
        this.stopAuthority = session.onAuthorityChange(() => {
            this.abortAll();
            if (this.active) this.close();
        });
    }

    get active(): boolean { return this.panel !== undefined; }
    /** A change is still on its way; Details keeps its own personal writes locked meanwhile. */
    get pending(): boolean { return this.writes.size > 0; }

    open(card: MenuCard, options: CardMenuOptions = {}): void {
        if (this.active) return;
        this.shownStamp = this.notInterested.stamp();
        const anchor = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        const source = card;
        const mark = this.acceptedMark.get(source);
        if (mark !== undefined) card = { ...card, notInterested: mark };
        // TVActionMenu.swift:429: open synchronously from the flags already known; with none, holding does nothing.
        this.show(this.flags.known(card), options, anchor, source);
    }

    private show(card: MenuCard, options: CardMenuOptions, anchor: HTMLElement | undefined, source: MenuCard): void {
        const rows = this.menuRows(card, options, source);
        if (rows.length === 0) {
            if (this.listening) {
                this.dismiss();
                this.host.closed();
            }
            return;
        }
        // While the menu is shown, a Not interested write for its card being answered, from here or from the page, draws it again.
        this.stopNotInterested ??= this.notInterested.subscribe(id => { if (id === this.shown?.card.id) this.refresh(); });
        const busy = this.writes.has(card.id) || this.notInterested.pending(card.id) !== undefined || this.host.pendingElsewhere?.() === true;
        const scrim = el("div", "card-actions-scrim card-menu-scrim");
        for (const type of ["click", "contextmenu"]) scrim.addEventListener(type, event => {
            if (event.target !== scrim) return;
            event.preventDefault();
            event.stopPropagation();
            this.close();
        });
        const menu = el("div", "action-popover card-menu");
        menu.setAttribute("role", "menu");
        menu.setAttribute("aria-label", card.title);
        const list = el("div", "action-popover-list");
        this.rows = rows.map(row => popoverRowButton({
            key: row.key,
            title: row.label,
            icon: row.icon,
            destructive: row.destructive,
            disabled: busy,
            role: "menuitem",
            rowClass: "card-menu-row",
            labelClass: "card-menu-label",
            iconClass: "card-menu-icon",
            destructiveClass: "card-menu-destructive",
            onSelect: () => {
                this.close();
                row.run();
            },
        }));
        list.append(...this.rows);
        menu.append(list);
        scrim.append(menu);
        if (!this.listening) this.capture();
        this.panel = scrim;
        this.list = list;
        this.shown = { card, options, anchor, source };
        this.container.appendChild(scrim);
        if (anchor !== undefined && anchor.isConnected) {
            anchor.classList.add(MENU_OPEN_CLASS);
            this.anchor = anchor;
        }
        placePopover(menu, anchor, list, this.rows.length);
        this.rows[0]?.focus({ preventScroll: true });
    }

    /** Something the rows depend on changed, such as a Details change finishing: redraw the open menu. */
    refresh(): void {
        const shown = this.shown;
        if (shown === undefined || this.panel === undefined) return;
        const next = this.flags.known(shown.card);
        const focused = document.activeElement?.getAttribute("data-focus");
        const press = heldSelect();
        const held = press !== undefined && press.element === document.activeElement ? press : undefined;
        this.panel?.remove();
        this.panel = undefined;
        this.list = undefined;
        this.show(next, shown.options, shown.anchor, shown.source);
        if (this.panel === undefined) return;
        const kept = this.rows.find(row => row.getAttribute("data-focus") === focused);
        kept?.focus({ preventScroll: true });
        // A held Select stays with its row through the redraw, unless the redrawn row is disabled.
        if (held !== undefined && kept !== undefined) moveSelect(held, kept);
    }

    /** Shows a failure alert that had to wait, once nothing else owns the screen. */
    showDeferredAlert(): void {
        if (this.deferredAlert === undefined || this.active || this.host.canAlert?.() === false) return;
        const { home } = this.deferredAlert;
        this.deferredAlert = undefined;
        this.alert(home);
    }

    private menuRows(card: MenuCard, options: CardMenuOptions, source: MenuCard): Row[] {
        const rows: Row[] = [];
        const home = options.home === true;
        // TVSeriesDetailView.swift:632-643: a season pill's menu holds only Mark Season Watched or Unwatched.
        if (card.seasonPill === true) {
            if (card.played === undefined) return rows;
            const watched = card.played;
            rows.push({ key: "watched", label: translate(watched ? "detail.more.markSeasonUnwatched" : "detail.more.markSeasonWatched"), icon: watched ? "circle" : "checkmark.circle", run: () => this.change(card.id, "watched", !watched, false) });
            return rows;
        }
        // TVEpisodeRail.swift:614-688 (post-silo-apple#1253): Watch state then Favorites and Watchlist alone.
        if (options.episodeRail === true) {
            if (card.played !== undefined) {
                const watched = card.played;
                rows.push({ key: "watched", label: translate(watched ? "detail.more.markEpisodeUnwatched" : "detail.more.markEpisodeWatched"), icon: watched ? "checkmark.circle.fill" : "checkmark.circle", run: () => this.change(card.id, "watched", !watched, false) });
            }
            if (card.favorite !== undefined) {
                const favorite = card.favorite;
                rows.push({ key: "favorites", label: translate(favorite ? "detail.more.removeFavorite" : "detail.more.addFavorite"), icon: favorite ? "heart.fill" : "heart", run: () => this.change(card.id, "favorites", !favorite, false) });
            }
            if (card.watchlist !== undefined) {
                const watchlist = card.watchlist;
                rows.push({ key: "watchlist", label: translate(watchlist ? "detail.watchlistRemove" : "detail.watchlistAdd"), icon: watchlist ? "bookmark.fill" : "bookmark", run: () => this.change(card.id, "watchlist", !watchlist, false) });
            }
            return rows;
        }
        // MediaCard.canSetWatched: SectionRow's handler, or a card with user state that is not a square audiobook cover.
        if (home || options.sectionRow === true || (card.played !== undefined && card.type !== "audiobook")) {
            const watched = card.played === true;
            rows.push({ key: "watched", label: watched ? "Mark as Unwatched" : "Mark as Watched", icon: watched ? "circle" : "checkmark.circle", run: () => this.change(card.id, "watched", !watched, home) });
        }
        if (card.favorite !== undefined) {
            const favorite = card.favorite;
            rows.push({ key: "favorites", label: favorite ? "Remove from Favorites" : "Add to Favorites", icon: favorite ? "heart.slash" : "heart", run: () => this.change(card.id, "favorites", !favorite, home) });
        }
        if (card.watchlist !== undefined) {
            const watchlist = card.watchlist;
            rows.push({ key: "watchlist", label: watchlist ? "Remove from Watchlist" : "Add to Watchlist", icon: watchlist ? "bookmark.slash" : "bookmark", run: () => this.change(card.id, "watchlist", !watchlist, home) });
        }
        // MediaCardPersonalState.offersNotInterested on MediaCard and TVMediaCard: a movie or series from a server that sends the mark. EpisodeThumbCard's menu has none.
        if (options.wide !== true && card.notInterested !== undefined && (card.type === "movie" || card.type === "series")) {
            // A write still out for the title, from this menu or the page, shows the state it will leave.
            const marked = this.notInterested.state(card.id, card.notInterested, this.shownStamp);
            rows.push({ key: "not-interested", label: translate(marked ? "cardMenu.showInRecommendations" : "cardMenu.notInterested"), icon: marked ? "hand.thumbsup" : "hand.thumbsdown", run: () => this.send(card.id, detailOperations.setNotInterested(card.id, !marked), home, () => {
                this.acceptedMark.set(source, !marked);
                if (!marked) this.host.markedNotInterested?.(card);
            }) });
        }
        const dismissal = options.dismissal;
        if (dismissal !== undefined) {
            rows.push({ key: "remove", label: translate(dismissal.surface === "next_up" ? "cardMenu.removeNextUp" : "cardMenu.removeContinueWatching"), icon: "xmark.circle", destructive: true, run: () => this.send(card.id, detailOperations.dismissHomeItem(card.id, dismissal), home, () => { this.host.dismissed?.(card); if (this.shown?.card.id === card.id) this.close(); }) });
        }
        return rows;
    }

    private change(id: string, kind: PersonalAction, target: boolean, home: boolean): void {
        this.send(id, detailOperations.setPersonal(kind, id, target), home, undefined, { kind, target });
    }

    private send(id: string, spec: ReturnType<typeof detailOperations.setPersonal>, home: boolean, accepted?: () => void, change?: { kind: PersonalAction; target: boolean }): void {
        // HomeViewModel.pendingWatchedUpdates: one change per card at a time, and none beside a pending Details change.
        if (this.writes.has(id) || this.notInterested.pending(id) !== undefined || this.host.pendingElsewhere?.() === true) return;
        const controller = new AbortController();
        this.writes.set(id, controller);
        const finish = change && this.flags.changing(id, change.kind);
        // Not interested goes through the one per-title store, so the page and other menus see this write while it is out.
        const target = spec.path.startsWith("/not-interested/") ? spec.method === "PUT" : undefined;
        if (target !== undefined) this.notInterested.start(id, target);
        this.session.call({ ...spec, profileScoped: true, replayAfterRefresh: false, signal: controller.signal }).then(() => {
            if (target !== undefined) this.notInterested.finish(id, this.writes.get(id) === controller ? target : undefined);
            if (this.writes.get(id) !== controller) return;
            this.writes.delete(id);
            finish?.(change?.target);
            accepted?.();
            if (this.shown?.card.id === id) this.refresh();
            this.host.applied(id, spec.path.startsWith("/watched/"));
        }, () => {
            if (target !== undefined) this.notInterested.finish(id, this.writes.get(id) === controller ? !target : undefined);
            if (this.writes.get(id) !== controller) return;
            this.writes.delete(id);
            finish?.();
            if (this.shown?.card.id === id) this.refresh();
            this.alert(home);
            // Even a lost answer may have landed; reread once the alert closes so the rows show what the server holds.
            this.host.applied(id, false);
        });
    }

    /** HomeView's `.alert` (home.updateFailed) or MediaActionFeedback (PersonalStateNotice.failed(nil)) elsewhere. */
    private alert(home: boolean): void {
        // A reopened menu keeps focus until it closes.
        if (this.shown !== undefined || this.host.canAlert?.() === false) { this.deferredAlert = { home }; return; }
        if (this.active) this.dismiss();
        const ok = el("button", "card-alert-button", home ? translate("home.updateFailed.ok") : "OK");
        ok.type = "button";
        ok.setAttribute("data-focus", "card-alert-ok");
        ok.addEventListener("click", () => this.close());
        const title = home ? translate("home.updateFailed.title") : "Couldn't Update Item";
        const message = home ? translate("home.updateFailed.message") : "Your change wasn't saved. Please try again.";
        const nodes = centredDialog({ style: "alert", id: "card-update-failed", title, message, buttons: [ok], behind: [] });
        if (!home) {
            const dialog = nodes.find(node => node.classList.contains("signin-alert"));
            const heading = dialog?.querySelector<HTMLElement>(".signin-alert-title");
            const copy = dialog?.querySelector<HTMLElement>(".signin-alert-text");
            if (heading !== null && heading !== undefined) markEnglishOnly(heading, title);
            if (copy !== null && copy !== undefined) markEnglishOnly(copy, message);
            markEnglishOnly(ok, "OK");
        }
        const scrim = el("div", "card-actions-scrim card-alert-scrim");
        scrim.append(...nodes);
        this.capture();
        this.panel = scrim;
        this.list = undefined;
        this.shown = undefined;
        this.rows = [ok];
        this.container.appendChild(scrim);
        ok.focus({ preventScroll: true });
    }

    close(): void {
        const shown = this.active;
        this.dismiss();
        if (shown) this.host.closed();
    }

    private dismiss(): void {
        this.stopNotInterested?.();
        this.stopNotInterested = undefined;
        this.anchor?.classList.remove(MENU_OPEN_CLASS);
        this.anchor = undefined;
        this.rows = [];
        this.list = undefined;
        this.shown = undefined;
        this.panel?.remove();
        this.panel = undefined;
        this.release();
    }

    private capture(): void {
        if (this.listening) return;
        this.listening = true;
        listenSelectRelease();
        this.host.opened();
        document.addEventListener("keydown", this.onKey, true);
        document.addEventListener("keyup", this.onRelease, true);
    }

    private release(): void {
        if (!this.listening) return;
        this.listening = false;
        // Select may still be down; the rest of that press must not reach what takes focus next.
        swallowSelect();
        document.removeEventListener("keydown", this.onKey, true);
        document.removeEventListener("keyup", this.onRelease, true);
    }

    private abortAll(): void {
        this.deferredAlert = undefined;
        for (const controller of this.writes.values()) controller.abort();
        this.writes.clear();
        this.flags.clear();
    }

    destroy(): void {
        this.abortAll();
        this.dismiss();
        this.stopAuthority();
    }

    private readonly onRelease = (event: KeyboardEvent): void => {
        if (remoteKey(event) !== "enter") return;
        event.preventDefault();
        event.stopImmediatePropagation();
        // The shared Select release names the row the press was made on, enabled and focused throughout; anything else runs nothing.
        const chosen = releasedSelect();
        if (chosen !== undefined && chosen === document.activeElement && this.rows.some(row => row === chosen)) chosen.click();
    };

    private readonly onKey = (event: KeyboardEvent): void => {
        const key = remoteKey(event);
        if (key === undefined && event.key !== "Tab") return;
        event.stopImmediatePropagation();
        event.preventDefault();
        if (key === "back") { this.close(); return; }
        if (this.panel === undefined) return;
        // The tvOS menu is a single column: Left and Right stay put.
        if (key === "up" || key === "down" || event.key === "Tab") {
            const index = this.rows.findIndex(row => row === document.activeElement);
            const step = key === "up" || event.shiftKey ? -1 : 1;
            const next = this.rows[Math.max(0, Math.min(this.rows.length - 1, index + step))];
            if (next !== undefined) {
                next.focus({ preventScroll: true });
                if (this.list !== undefined && this.list.classList.contains("action-popover-scroll")) {
                    const top = next.offsetTop;
                    const bottom = top + next.offsetHeight;
                    if (top < this.list.scrollTop) this.list.scrollTop = top;
                    else if (bottom > this.list.scrollTop + this.list.clientHeight) this.list.scrollTop = bottom - this.list.clientHeight;
                }
            }
        }
        // Enter waits for its release (onRelease); the long press that opened the menu never names a row.
    };
}
