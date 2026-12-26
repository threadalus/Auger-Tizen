import type { FocusTarget } from "./browseFocus.ts";
import type { Route } from "./browseRoutes.ts";
import type { BrowseStack, StackAdapter } from "./browseStack.ts";

type WatchPartyRoute = Extract<Route, { kind: "watchParty" }>;
export type BrowseNavigationRoute = Exclude<Route, WatchPartyRoute> | Pick<WatchPartyRoute, "kind" | "anchor" | "focus" | "stale">;

export function isRequestsHub(route: BrowseNavigationRoute | undefined): route is Extract<Route, { kind: "requests" }> {
    return route?.kind === "requests" && route.page.root;
}

function isSavedList(route: BrowseNavigationRoute): boolean {
    return route.kind === "personal" && route.source !== "history";
}

function isPersonalRoot(route: BrowseNavigationRoute): boolean {
    return isSavedList(route) || isRequestsHub(route) || (route.kind === "watchParty" && route.anchor !== undefined);
}

export function isBrowseShellRoot(route: BrowseNavigationRoute): boolean {
    return route.kind === "home" || route.kind === "for_you" || route.kind === "library" || route.kind === "calendar"
        || isSavedList(route) || isRequestsHub(route);
}

export function tabFocus(route: BrowseNavigationRoute): FocusTarget {
    let key: string = route.kind;
    if (route.kind === "library") {
        const type = route.library.type;
        key = type === "music" || type === "audiobooks" || type === "series" ? type : "movies";
    } else if (route.kind === "personal") key = route.anchor ?? "profiles";
    else if (route.kind === "requests" || route.kind === "watchParty") key = route.anchor ?? "home";
    return { zone: "nav", key };
}

export function pushProfileDestination<T extends BrowseNavigationRoute>(
    stack: BrowseStack<T>, makeRoute: (anchor: string) => T, historyAnchor?: string,
): void {
    if (historyAnchor === undefined) stack.clearPersonalRoot();
    const origin = stack.top();
    if (origin === undefined) return;
    const anchor = historyAnchor ?? tabFocus(origin).key;
    stack.push(makeRoute(anchor));
    origin.focus = { zone: "nav", key: anchor };
}

export function hasData(current: BrowseNavigationRoute): boolean {
    switch (current.kind) {
        case "notifications": return true;
        case "requests": return current.page.hasData();
        // The hub reads nothing to open: its support answer comes with the entry point.
        case "watchParty": return true;
        case "calendar":
            return current.calendar.data !== undefined;
        case "resume":
            return false;
        case "personal":
            return current.pages.page !== undefined;
        case "library":
            return current.discovery?.mode === "Browse" ? current.discovery.snapshot !== undefined : current.discovery?.data !== undefined;
        // A loaded filmography is kept; only a missing person is read again (Apple loadInitial: person == nil, items.isEmpty).
        case "person": return current.person.hasData();
        case "libraryResults":
        case "homeSection":
            return current.pages.page !== undefined;
        case "search":
            return current.search.hasData();
        case "boxSet":
            return current.data !== undefined;
        default:
            return current.data !== undefined;
    }
}

export function markEntryStale(entry: BrowseNavigationRoute): void {
    entry.stale = true;
    if (entry.kind === "person") entry.person.markStale();
    else if (entry.kind === "search") entry.search.markStale();
    else if (entry.kind === "requests") entry.page.markStale();
}

export function createBrowseAdapter<T extends BrowseNavigationRoute>(
    effects: Pick<StackAdapter<T>, "cover" | "retire" | "arrive" | "onBeforeCover" | "onBeforeReveal" | "deliverSignal">,
    notificationsEnabled: () => boolean,
): StackAdapter<T> {
    return {
        ...effects,
        hasData,
        admissible: route => route.kind === "requests" ? route.page.admissible() : route.kind !== "notifications" || notificationsEnabled(),
        entersContentOnClose: isRequestsHub,
        isPersonalRoot,
        returnFocus: (revealed, popped) => popped.kind === "personal" || isPersonalRoot(popped) ? tabFocus(revealed) : revealed.focus,
        deliverSignal: (entry, signal, visible, inStack) => {
            switch (signal.kind) {
                case "catalog.changed":
                    markEntryStale(entry);
                    return;
                case "playback.resumed":
                    if (inStack) markEntryStale(entry);
                    else if (entry.kind === "calendar") entry.stale = true;
                    return;
                case "requests.capability":
                    if (entry.kind === "search") entry.search.onSignal?.(signal, visible);
                    return;
                case "requests.changed":
                    if (entry.kind === "requests") {
                        entry.stale = true;
                        entry.page.onSignal?.(signal, visible);
                    } else if (entry.kind === "search") entry.search.onSignal?.(signal, visible);
                    return;
                default:
                    effects.deliverSignal?.(entry, signal, visible, inStack);
            }
        },
    };
}
