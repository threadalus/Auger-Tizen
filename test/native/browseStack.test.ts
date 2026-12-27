import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { Paint } from "../../src/ui/browseEnv.ts";
import type { FocusTarget } from "../../src/ui/browseFocus.ts";
import { createBrowseAdapter, isBrowseShellRoot, pushProfileDestination, type BrowseNavigationRoute } from "../../src/ui/browseNavigation.ts";
import { newPages, newRoute } from "../../src/ui/browseRoutes.ts";
import { createBrowseStack } from "../../src/ui/browseStack.ts";
import { calendarState } from "../../src/ui/calendarState.ts";
import { createPerson } from "../../src/ui/person.ts";
import { createRequests } from "../../src/ui/requestsModule.ts";
import { createSearch } from "../../src/ui/search.ts";
import { settle } from "./support/clock.ts";
import { FakeDetails } from "./support/fakeDetails.ts";
import { FakeRequests } from "./support/fakeRequests.ts";
import { connected, signIn } from "./support/harness.ts";

function library(type: "movies" | "series") {
    return newRoute({ kind: "library", library: { id: type, name: type, type, sortOrder: 0 }, pages: newPages() });
}

function personal(source: "history" | "watchlist" | "favorites", anchor?: string) {
    return newRoute({ kind: "personal", source, ...(anchor && { anchor }), filter: "movie", pages: newPages(), pendingIndex: undefined });
}

const item = (id: string) => newRoute({ kind: "item", id, title: id, data: undefined });
const nav = (key: string): FocusTarget => ({ zone: "nav", key });

async function setup() {
    const h = await connected();
    await signIn(h);
    const catalog = new FakeRequests();
    h.fake.catalog = catalog;
    const owner = (await h.core.profiles.list()).find(profile => profile.id === "p-owner");
    assert.ok(owner);
    h.core.profiles.select(owner);
    const home = newRoute({ kind: "home", data: { libraries: [], sections: [] } });
    const arrivals: { route: BrowseNavigationRoute; paint: Paint }[] = [];
    const retired: BrowseNavigationRoute[] = [];
    const trace: string[] = [];
    const signals: { route: BrowseNavigationRoute; visible: boolean }[] = [];
    let disposals = 0;
    const label = (route: BrowseNavigationRoute) => route.kind === "item" ? route.id : route.kind;
    const stack = createBrowseStack<BrowseNavigationRoute>({
        session: h.core.session,
        home,
        clock: h.clock,
        adapter: createBrowseAdapter({
            deliverSignal(route, _signal, visible) { signals.push({ route, visible }); },
            cover(route) {
                trace.push(`${label(route)}:cover`);
                if (route.kind === "requests") route.page.cover();
                else if (route.kind === "search") route.search.cover();
                else if (route.kind === "person") route.person.cover();
            },
            retire(route) {
                trace.push(`${label(route)}:retire`);
                retired.push(route);
                if (route.kind === "requests") route.page.retire();
                else if (route.kind === "search") route.search.retire();
                else if (route.kind === "person") route.person.retire();
            },
            arrive(route, why, focus, enter) {
                trace.push(`${label(route)}:arrive:${why}`);
                arrivals.push({ route, paint: enter ? { focus, enter: true } : { focus } });
                requests.setVisible(route.kind === "requests" ? route.page : undefined);
                if (route.kind === "requests") route.page.arrive(why, focus);
                else if (route.kind === "search") route.search.arrive(why, focus);
                else if (route.kind === "person") route.person.arrive(why);
            },
        }, () => false),
        onDispose: () => { disposals++; requests.dispose(); },
    });
    const requests = createRequests({
        session: h.core.session,
        clock: h.clock,
        foreground: stack.foreground,
        onCapabilityChange: (cap, { refreshSearch }) => {
            stack.publish({ kind: "requests.capability", enabled: cap.enabled, refreshSearch });
            if (!cap.enabled) stack.closeInadmissible();
        },
        onStale: () => stack.publish({ kind: "requests.changed" }),
    });
    const search = createSearch({
        session: h.core.session,
        clock: h.clock,
        foreground: stack.foreground,
        audiobooksEnabled: () => false,
        requestsEnabled: () => requests.capability.enabled,
    });
    return { ...h, catalog, stack, requests, search, home, arrivals, retired, trace, signals, disposals: () => disposals };
}

test("BrowseStack covers before arriving and retires only unretained routes on Back and replacement", async () => {
    const { stack, trace, retired } = await setup();
    stack.start();
    stack.push(item("first"));
    stack.replaceTop(item("second"));
    stack.pop();
    assert.equal(stack.pop(), undefined);
    assert.deepEqual(trace, [
        "home:arrive:push", "home:cover", "first:arrive:push", "first:cover", "first:retire",
        "second:arrive:push", "second:cover", "second:retire", "home:arrive:reveal",
    ]);

    const movies = library("movies");
    stack.setRoot("movies", movies);
    stack.selectRoot(movies);
    stack.pop();
    assert.equal(retired.includes(movies), false);
    stack.selectRoot(movies);
    assert.equal(stack.top(), movies);
    assert.equal(trace.at(-1), "library:arrive:push");
    stack.dispose();
});

test("Profile-menu roots replace each other over a retained Library and Back restores its selected tab", async () => {
    const { stack, home, arrivals, retired } = await setup();
    const series = library("series");
    stack.setRoot("series", series);
    stack.selectRoot(series);
    pushProfileDestination(stack, personal("watchlist"));
    const watchlist = stack.top();
    const title = item("a-title");
    stack.push(title);
    pushProfileDestination(stack, personal("favorites"));
    const favorites = stack.top();
    assert.deepEqual(stack.entries(), [home, series, favorites]);
    assert.deepEqual(retired, [watchlist, title]);

    stack.pop();
    assert.equal(stack.top(), series);
    assert.equal(stack.root("series"), series);
    assert.deepEqual(arrivals.at(-1)?.paint.focus, nav("series"));
    stack.dispose();
});

test("History stays pushed over the selected tab and Back restores its entry focus", async () => {
    const { stack, arrivals } = await setup();
    const movies = library("movies");
    stack.setRoot("movies", movies);
    stack.selectRoot(movies);
    pushProfileDestination(stack, personal("history", "profiles"));
    const history = stack.top();
    assert.ok(history);
    assert.equal(isBrowseShellRoot(history), false);
    assert.equal(stack.clearPersonalRoot(), false);
    assert.equal(stack.top(), history);
    stack.pop();
    assert.equal(stack.top(), movies);
    assert.deepEqual(arrivals.at(-1)?.paint.focus, nav("profiles"));

    pushProfileDestination(stack, personal("watchlist"));
    const watchlist = stack.top();
    pushProfileDestination(stack, personal("history"));
    stack.pop();
    assert.equal(stack.top(), watchlist);
    assert.deepEqual(arrivals.at(-1)?.paint.focus, nav("movies"));
    stack.dispose();
});

test("Watch Party returns to the originating tab from the Profile menu and to the title from Details", async () => {
    const { stack, arrivals } = await setup();
    const series = library("series");
    stack.setRoot("series", series);
    stack.selectRoot(series);
    pushProfileDestination(stack, personal("watchlist"));
    pushProfileDestination(stack, { kind: "watchParty", focus: undefined, stale: false });
    const party = stack.top();
    assert.ok(party?.kind === "watchParty");
    assert.equal(party.anchor, "series");
    assert.equal(isBrowseShellRoot(party), false);
    stack.pop();
    assert.equal(stack.top(), series);
    assert.deepEqual(arrivals.at(-1)?.paint.focus, nav("series"));

    const title = item("a-title");
    title.focus = { zone: "actions", key: "more" };
    stack.push(title);
    stack.push({ kind: "watchParty", focus: undefined, stale: false });
    assert.equal(stack.clearPersonalRoot(), false);
    stack.pop();
    assert.equal(stack.top(), title);
    assert.deepEqual(arrivals.at(-1)?.paint.focus, { zone: "actions", key: "more" });
    stack.dispose();
});

test("Requests capability loss closes exposed Requests pages and Back skips a disabled hub under Search", async () => {
    const { stack, requests, search, catalog, clock, home, arrivals, retired } = await setup();
    await requests.probe();
    assert.equal(requests.capability.enabled, true);
    const openHub = () => newRoute({ kind: "requests", page: requests.open({ kind: "hub" }) });
    stack.start();
    pushProfileDestination(stack, openHub());
    const firstHub = stack.top();
    pushProfileDestination(stack, openHub());
    const hub = stack.top();
    assert.deepEqual(stack.entries(), [home, hub]);
    const detail = newRoute({ kind: "requests", page: requests.open({ kind: "request", id: catalog.record.id }) });
    assert.ok(hub && isBrowseShellRoot(hub));
    assert.equal(isBrowseShellRoot(detail), false);
    stack.push(detail);
    await settle();

    catalog.enabled = false;
    await requests.probe();
    assert.equal(stack.top(), home);
    assert.deepEqual(retired, [firstHub, detail, hub]);
    assert.deepEqual(arrivals.at(-1), { route: home, paint: { focus: undefined, enter: true } });

    catalog.enabled = true;
    await requests.probe();
    pushProfileDestination(stack, openHub());
    const searchRoute = newRoute({ kind: "search", search });
    stack.push(searchRoute);
    search.setQuery("Heat");
    await clock.advance(300);
    await settle();
    assert.ok((search.snapshot().requests?.length ?? 0) > 0);

    catalog.enabled = false;
    await requests.probe();
    assert.equal(stack.top(), searchRoute);
    assert.deepEqual(search.snapshot().requests, []);
    stack.pop();
    assert.equal(stack.top(), home);
    assert.equal(arrivals.at(-1)?.paint.enter, true);
    stack.dispose();
});

test("A Requests detail opened from Search closes without entering the content below it", async () => {
    const { stack, requests, search, catalog, arrivals } = await setup();
    await requests.probe();
    const fromSearch = newRoute({ kind: "search", search });
    const focus = { zone: "grid", key: "movie:1" };
    fromSearch.focus = focus;
    stack.push(fromSearch);
    stack.push(newRoute({ kind: "requests", page: requests.open({ kind: "request", id: catalog.record.id }) }));
    assert.equal(stack.clearPersonalRoot(), false);
    catalog.enabled = false;
    await requests.probe();
    assert.equal(stack.top(), fromSearch);
    assert.deepEqual(arrivals.at(-1)?.paint, { focus });
    stack.dispose();
});

test("Browse signals are deduplicated across retained and stacked routes and target the appropriate modules", async () => {
    const { stack, requests, search, home, signals } = await setup();
    const calendar = newRoute({ kind: "calendar", calendar: calendarState() });
    const movies = library("movies");
    const page = requests.open({ kind: "hub" });
    const hub = newRoute({ kind: "requests", page });
    const searchRoute = newRoute({ kind: "search", search });
    const markStale = mock.method(page, "markStale");
    const requestSignal = mock.fn(page.onSignal);
    const searchSignal = mock.fn(search.onSignal);
    page.onSignal = requestSignal;
    search.onSignal = searchSignal;
    stack.setRoot("movies", movies);
    stack.setRoot("calendar", calendar);
    stack.setRoot("hub", hub);
    stack.selectRoot(movies);
    stack.push(hub);
    stack.push(searchRoute);

    stack.publish({ kind: "title.personal" });
    assert.deepEqual(signals, [
        { route: home, visible: false }, { route: movies, visible: false }, { route: calendar, visible: false },
        { route: hub, visible: false }, { route: searchRoute, visible: true },
    ]);
    stack.publish({ kind: "catalog.changed" });
    assert.equal(markStale.mock.callCount(), 1);
    assert.equal(home.stale, true);
    assert.equal(movies.stale, true);
    assert.equal(searchRoute.stale, true);

    const series = library("series");
    stack.setRoot("series", series);
    calendar.stale = false;
    series.stale = false;
    searchRoute.stale = false;
    stack.publish({ kind: "playback.resumed" });
    assert.equal(searchRoute.stale, true);
    assert.equal(calendar.stale, true);
    assert.equal(series.stale, false);
    assert.equal(markStale.mock.callCount(), 2);

    const changed = { kind: "requests.changed" } as const;
    stack.publish(changed);
    assert.deepEqual(requestSignal.mock.calls.map(call => call.arguments), [[changed, false]]);
    assert.deepEqual(searchSignal.mock.calls.map(call => call.arguments), [[changed, true]]);
    stack.dispose();
});

test("A pending Person read cannot paint or change focus after Back", async () => {
    const { stack, fake, home, arrivals, core, clock } = await setup();
    fake.catalog = new FakeDetails();
    const paints: (Paint | undefined)[] = [];
    const person = createPerson({ id: "7", title: "River Vale", session: core.session, clock, foreground: stack.foreground, onChange: paint => paints.push(paint) });
    const held = fake.hold("/catalog/people/7", true);
    const heldCredits = [fake.hold("/catalog/query", true), fake.hold("/catalog/query", true), fake.hold("/catalog/query", true)];
    home.focus = nav("home");
    stack.start();
    stack.push(newRoute({ kind: "person", id: "7", title: "River Vale", person }));
    await settle();
    assert.equal(fake.heldReplies, 4);
    assert.equal(stack.foreground.busy(), true);
    stack.pop();
    const paintCount = paints.length;
    assert.equal(stack.foreground.busy(), false);
    held.release();
    for (const credits of heldCredits) credits.release();
    await settle();
    assert.equal(fake.heldReplies, 0);
    assert.equal(person.snapshot().page, undefined);
    assert.equal(person.snapshot().person, undefined);
    assert.equal(paints.length, paintCount);
    assert.deepEqual(arrivals.at(-1), { route: home, paint: { focus: nav("home") } });
    stack.dispose();
});

test("A Profile switch aborts pending reads and retires retained and stacked routes once", async () => {
    const { stack, fake, home, retired, core, clock, search, requests, disposals } = await setup();
    await requests.probe();
    const movies = library("movies");
    const searchRoute = newRoute({ kind: "search", search });
    const hub = newRoute({ kind: "requests", page: requests.open({ kind: "hub" }) });
    const person = createPerson({ id: "7", title: "River Vale", session: core.session, clock, foreground: stack.foreground });
    const personRoute = newRoute({ kind: "person", id: "7", title: "River Vale", person });
    const held = fake.hold("/catalog/people/7", true);
    const heldCredits = [fake.hold("/catalog/query", true), fake.hold("/catalog/query", true), fake.hold("/catalog/query", true)];
    stack.setRoot("movies", movies);
    stack.selectRoot(movies);
    stack.push(hub);
    stack.push(searchRoute);
    fake.catalog = new FakeDetails();
    stack.push(personRoute);
    await settle();
    assert.equal(fake.heldReplies, 4);
    assert.equal(stack.foreground.busy(), true);

    const other = (await core.profiles.list()).find(profile => profile.id !== "p-owner");
    assert.ok(other);
    core.profiles.select(other);
    assert.equal(stack.disposed, true);
    assert.equal(stack.foreground.busy(), false);
    assert.equal(stack.top(), undefined);
    assert.deepEqual(retired, [home, movies, hub, searchRoute, personRoute]);

    held.release();
    for (const credits of heldCredits) credits.release();
    await settle();
    assert.equal(fake.heldReplies, 0);
    assert.equal(person.snapshot().page, undefined);
    assert.equal(person.snapshot().person, undefined);
    stack.push(item("late"));
    stack.pop();
    stack.publish({ kind: "catalog.changed" });
    assert.equal(stack.top(), undefined);
    assert.equal(home.stale, false);
    stack.dispose();
    assert.equal(disposals(), 1);
});
