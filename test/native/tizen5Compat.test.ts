import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { SHIPPED_LANGUAGES } from "../../src/i18n/language.ts";
import { CountRules, installAbortSignalShim, installBodyAbortShim, installDateTimeStyleShim, installDomShims, installFocusScrollShim, installIntersectionObserverShim, installNumberFormatPartsShim, installResizeObserverShim } from "../../src/compat/tizen5.ts";

type FormatOptions = Intl.DateTimeFormatOptions;

/** Chromium 63: unknown options are ignored, so a style alone prints the numeric default. */
function oldIntl(seen: (FormatOptions | undefined)[]): { DateTimeFormat: Intl.DateTimeFormatConstructor } {
    class OldDateTimeFormat {
        private readonly native: Intl.DateTimeFormat;
        constructor(locales?: string, options?: FormatOptions) {
            seen.push(options);
            const { dateStyle: _date, timeStyle: _time, hourCycle: _cycle, ...known } = options ?? {};
            this.native = new Intl.DateTimeFormat(locales, known);
        }
        format(date: Date | number): string { return this.native.format(date); }
        static supportedLocalesOf(locales: string | string[]): string[] { return Intl.DateTimeFormat.supportedLocalesOf(locales); }
    }
    return { DateTimeFormat: OldDateTimeFormat as unknown as Intl.DateTimeFormatConstructor };
}

const AT = Date.UTC(2026, 11, 19, 0, 5);

test("date and time styles the engine ignores are written out as their parts", () => {
    const seen: (FormatOptions | undefined)[] = [];
    const intl = oldIntl(seen);
    assert.equal(new intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" } as FormatOptions).format(AT), "12/19/2026", "the stand-in ignores styles");
    assert.equal(installDateTimeStyleShim(intl), true);
    const shown = (options: FormatOptions): string => new intl.DateTimeFormat("en", { ...options, timeZone: "UTC" }).format(AT);
    assert.equal(shown({ dateStyle: "medium" }), "Dec 19, 2026");
    assert.equal(shown({ dateStyle: "long" }), "December 19, 2026");
    assert.match(shown({ timeStyle: "short" }), /^12:05\sAM$/);
    assert.deepEqual(seen.at(-1), { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
});

test("the date is still readable without formatToParts", () => {
    const intl = oldIntl([]);
    installDateTimeStyleShim(intl);
    const date = new intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
    assert.equal(date.formatToParts(AT).map(part => part.value).join(""), "Dec 19, 2026");
});

test("legacy catalog counts use each shipped language's cardinal forms", () => {
    for (const tag of SHIPPED_LANGUAGES) {
        const native = new Intl.PluralRules(tag), legacy = new CountRules(tag);
        for (const n of [...Array(201).keys(), 1000, 1_000_000]) {
            assert.equal(legacy.select(n), native.select(n), tag + " " + n);
        }
    }
});

test("audio layout and bitrate boundaries keep title digits without lookbehind", async () => {
    Reflect.set(globalThis, "LEGACY_REGEX", true);
    try {
        const { audioTitle }: typeof import("../../src/player/trackLabels.ts") = await import(new URL("../../src/player/trackLabels.ts?legacy", import.meta.url).href);
        assert.equal(audioTitle("Commentary 7.1.4 AC3 640kbps 48 kHz", undefined), "Commentary");
        assert.equal(audioTitle("Chapter 15.1 Remastered 6ch", undefined), "Chapter 15.1 Remastered");
        assert.equal(audioTitle("MixA192kbps Stereo", undefined), "MixA192kbps");
    } finally {
        Reflect.deleteProperty(globalThis, "LEGACY_REGEX");
    }
});

test("a 24-hour clock setting survives an engine that ignores hourCycle", () => {
    const seen: (FormatOptions | undefined)[] = [];
    const intl = oldIntl(seen);
    installDateTimeStyleShim(intl);
    const shown = (options: FormatOptions): string => new intl.DateTimeFormat("en", { ...options, timeZone: "UTC" }).format(Date.UTC(2026, 11, 19, 20, 5));
    assert.equal(shown({ timeStyle: "short", hourCycle: "h23" }), "20:05");
    assert.match(shown({ hour: "numeric", minute: "2-digit", hourCycle: "h12" }), /^8:05\sPM$/);
    assert.equal(shown({ hour: "2-digit", minute: "2-digit", hour12: false, hourCycle: "h12" }), "20:05", "an explicit hour12 wins, as in the standard");
});

test("options without a style, a missing options object and a call without new behave as before", () => {
    const seen: (FormatOptions | undefined)[] = [];
    const intl = oldIntl(seen);
    installDateTimeStyleShim(intl);
    new intl.DateTimeFormat("en");
    assert.deepEqual(seen.at(-1) ?? {}, {});
    assert.equal(intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" }).format(AT), "Dec 19");
    assert.deepEqual(intl.DateTimeFormat.supportedLocalesOf("en"), ["en"]);
});

test("an engine that knows the styles is left alone", () => {
    const intl = { DateTimeFormat: Intl.DateTimeFormat };
    assert.equal(installDateTimeStyleShim(intl), false);
    assert.equal(intl.DateTimeFormat, Intl.DateTimeFormat);
});

test("number parts name the locale's decimal mark where formatToParts is missing", () => {
    const parts = (locale: string, value: number): Intl.NumberFormatPart[] => {
        const native = new Intl.NumberFormat(locale, { useGrouping: false });
        const proto: { format(value: number): string; formatToParts?: (value: number) => Intl.NumberFormatPart[] } = { format: amount => native.format(amount) };
        assert.equal(installNumberFormatPartsShim(proto), true);
        assert.ok(proto.formatToParts);
        return proto.formatToParts(value);
    };
    assert.deepEqual(parts("ar-EG", 1.1), [{ type: "integer", value: "١" }, { type: "decimal", value: "٫" }, { type: "fraction", value: "١" }]);
    assert.deepEqual(parts("de", 12.5), [{ type: "integer", value: "12" }, { type: "decimal", value: "," }, { type: "fraction", value: "5" }]);
    assert.deepEqual(parts("en", 7), [{ type: "integer", value: "7" }], "a whole number has no decimal part");
    const native = { format: () => "", formatToParts: () => [] };
    assert.equal(installNumberFormatPartsShim(native), false);
});

test("a size observer reports once watching starts, when fonts land and when the window resizes, until it stops", async () => {
    const fonts = new EventTarget();
    const scope = Object.assign(new EventTarget(), { document: { fonts }, ResizeObserver: undefined as typeof ResizeObserver | undefined });
    assert.equal(installResizeObserverShim(scope), true);
    assert.ok(scope.ResizeObserver);
    let calls = 0;
    const observer = new scope.ResizeObserver(() => { calls += 1; });
    const target = {} as Element;
    observer.observe(target);
    observer.observe(target);
    assert.equal(calls, 0, "never during observe()");
    await delay(5);
    assert.equal(calls, 1, "several observe() calls in one turn report together");
    fonts.dispatchEvent(new Event("loadingdone"));
    assert.equal(calls, 2);
    scope.dispatchEvent(new Event("resize"));
    assert.equal(calls, 3);
    observer.observe(target);
    observer.disconnect();
    fonts.dispatchEvent(new Event("loadingdone"));
    scope.dispatchEvent(new Event("resize"));
    await delay(5);
    assert.equal(calls, 3, "a stopped observer hears nothing, even a report already on its way");
    const native = Object.assign(new EventTarget(), { document: {}, ResizeObserver: scope.ResizeObserver });
    assert.equal(installResizeObserverShim(native), false);
});

class IntersectionTarget extends EventTarget {
    isConnected = true;
    reads = 0;
    rect: { top: number; right: number; bottom: number; left: number; width: number; height: number };
    constructor(rect: { top: number; right: number; bottom: number; left: number; width: number; height: number }) { super(); this.rect = rect; }
    getBoundingClientRect(): DOMRect { this.reads += 1; return this.rect as DOMRect; }
}

test("an engine without IntersectionObserver reports a visible card once, after observe returns", async () => {
    const scope = Object.assign(new EventTarget(), { innerWidth: 100, innerHeight: 100, IntersectionObserver: undefined as typeof IntersectionObserver | undefined });
    assert.equal(installIntersectionObserverShim(scope), true);
    assert.ok(scope.IntersectionObserver);
    const target = new IntersectionTarget({ top: 10, right: 50, bottom: 50, left: 10, width: 40, height: 40 }) as IntersectionTarget & Element;
    const seen: IntersectionObserverEntry[][] = [];
    const observer = new scope.IntersectionObserver(entries => seen.push(entries));
    observer.observe(target);
    observer.observe(target);
    assert.equal(seen.length, 0);
    await delay(5);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.length, 1);
    assert.equal(seen[0]?.[0]?.target, target);
    assert.equal(seen[0]?.[0]?.isIntersecting, true);
    scope.dispatchEvent(new Event("scroll"));
    scope.dispatchEvent(new Event("resize"));
    await delay(5);
    assert.equal(seen.length, 1, "unchanged visibility does not trigger another page read");
    observer.unobserve(target);
    assert.equal(getEventListeners(scope, "scroll").length, 0);
    assert.equal(getEventListeners(scope, "resize").length, 0);
    observer.observe(target);
    observer.disconnect();
    await delay(5);
    assert.equal(seen.length, 1, "disconnect cancels the pending report");
    assert.equal(installIntersectionObserverShim(scope), false);
});

test("the IntersectionObserver shim ignores detached and off-viewport cards, then notices them after a scroll", async () => {
    const scope = Object.assign(new EventTarget(), { innerWidth: 100, innerHeight: 100, IntersectionObserver: undefined as typeof IntersectionObserver | undefined });
    installIntersectionObserverShim(scope);
    assert.ok(scope.IntersectionObserver);
    const detached = new IntersectionTarget({ top: 10, right: 50, bottom: 50, left: 10, width: 40, height: 40 }) as IntersectionTarget & Element;
    detached.isConnected = false;
    const offscreen = new IntersectionTarget({ top: 120, right: 50, bottom: 160, left: 10, width: 40, height: 40 }) as IntersectionTarget & Element;
    const entries: IntersectionObserverEntry[] = [];
    const observer = new scope.IntersectionObserver(next => entries.push(...next));
    observer.observe(detached);
    observer.observe(offscreen);
    await delay(5);
    assert.deepEqual(entries.map(entry => [entry.target, entry.isIntersecting]), [[detached, false], [offscreen, false]]);

    detached.isConnected = true;
    offscreen.rect = { top: 20, right: 50, bottom: 60, left: 10, width: 40, height: 40 };
    scope.dispatchEvent(new Event("scroll"));
    await delay(5);
    assert.deepEqual(entries.map(entry => [entry.target, entry.isIntersecting]), [
        [detached, false], [offscreen, false], [detached, true], [offscreen, true],
    ]);

    observer.disconnect();
});

test("the IntersectionObserver shim applies root margins and releases connected cards after detachment", async () => {
    const scope = Object.assign(new EventTarget(), { innerWidth: 100, innerHeight: 100, IntersectionObserver: undefined as typeof IntersectionObserver | undefined });
    installIntersectionObserverShim(scope);
    assert.ok(scope.IntersectionObserver);
    const root = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ top: 0, right: 100, bottom: 100, left: 0, width: 100, height: 100 }) }) as EventTarget & Element;
    const target = new IntersectionTarget({ top: 10, right: 130, bottom: 50, left: 90, width: 40, height: 40 }) as IntersectionTarget & Element;
    const entries: IntersectionObserverEntry[] = [];
    const observer = new scope.IntersectionObserver(next => entries.push(...next), { root, rootMargin: "0px -20px" });
    observer.observe(target);
    await delay(5);
    assert.deepEqual(entries.map(entry => entry.isIntersecting), [false], "the negative right margin shrinks the root");
    target.rect = { top: 10, right: 90, bottom: 50, left: 50, width: 40, height: 40 };
    root.dispatchEvent(new Event("scroll"));
    await delay(5);
    assert.deepEqual(entries.map(entry => entry.isIntersecting), [false, true]);
    target.isConnected = false;
    const reads = target.reads;
    scope.dispatchEvent(new Event("scroll"));
    await delay(5);
    assert.deepEqual(entries.map(entry => entry.isIntersecting), [false, true, false]);
    assert.equal(target.reads, reads, "a detached target is not measured again");
    assert.equal(getEventListeners(scope, "scroll").length, 0, "detached targets release the viewport listener");
    assert.equal(getEventListeners(scope, "resize").length, 0);
    assert.equal(getEventListeners(root, "scroll").length, 0);
    observer.disconnect();
});

test("an abort signal without throwIfAborted or timeout gains both", async () => {
    class OldSignal { aborted = false; }
    const host = OldSignal as unknown as typeof AbortSignal;
    assert.equal(installAbortSignalShim(host, AbortController), true);
    const signal = new OldSignal() as unknown as AbortSignal;
    assert.doesNotThrow(() => signal.throwIfAborted());
    Object.assign(signal, { aborted: true });
    assert.throws(() => signal.throwIfAborted(), { name: "AbortError" });
    const timed = host.timeout(5);
    assert.equal(timed.aborted, false);
    await delay(20);
    assert.equal(timed.aborted, true);
    assert.equal(installAbortSignalShim(AbortSignal, AbortController), false);
    assert.equal(installAbortSignalShim(undefined, AbortController), false);
});

/** Just enough of a node for the DOM shims: children, attributes and a parent. */
class FakeElement extends EventTarget {
    readonly children: (FakeElement | string)[] = [];
    readonly attributes = new Map<string, string>();
    parent: FakeElement | undefined;
    focused = 0;
    blurred = 0;
    get firstChild(): FakeElement | string | null { return this.children[0] ?? null; }
    removeChild(child: FakeElement | string): void { this.children.splice(this.children.indexOf(child), 1); }
    append(...nodes: (FakeElement | string)[]): void { for (const node of nodes) { if (node instanceof FakeElement) node.parent = this; this.children.push(node); } }
    hasAttribute(name: string): boolean { return this.attributes.has(name); }
    setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
    removeAttribute(name: string): void { this.attributes.delete(name); }
    closest(selector: string): FakeElement | null { return this.attributes.has(selector.slice(1, -1)) ? this : this.parent?.closest(selector) ?? null; }
    contains(node: unknown): boolean { return node === this || this.children.some(child => child instanceof FakeElement && child.contains(node)); }
    focus(): void { this.focused += 1; }
    blur(): void { this.blurred += 1; }
}
interface Shimmed { replaceChildren(...nodes: unknown[]): void; toggleAttribute(name: string, force?: boolean): boolean; inert: boolean }

function oldPage(): { make: () => FakeElement & Shimmed; image: new () => FakeElement & { complete: boolean; naturalWidth: number; decode(): Promise<void> }; active: (node: FakeElement) => void } {
    class Element_ extends FakeElement {}
    class Image_ extends Element_ { complete = false; naturalWidth = 0; }
    class Fragment_ extends FakeElement {}
    const document = { activeElement: undefined as unknown };
    installDomShims({ document, Element: Element_, HTMLElement: Element_, HTMLImageElement: Image_, Document: Fragment_, DocumentFragment: Fragment_ });
    assert.equal(typeof Reflect.get(Fragment_.prototype, "replaceChildren"), "function", "fragments too");
    return { make: () => new Element_() as Element_ & Shimmed, image: Image_ as never, active: node => { document.activeElement = node; } };
}

/** Chromium 63 under the abort polyfill: the answer's headers arrive, its body stalls, and an abort then goes unheard. */
function stalledFetch(chunk?: string): { scope: { fetch: typeof fetch }; cancelled: () => boolean } {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
        start(controller) { if (chunk !== undefined) controller.enqueue(new TextEncoder().encode(chunk)); },
        cancel() { cancelled = true; },
    });
    return { scope: { fetch: async () => new Response(body, { status: 206, headers: { ETag: "one" } }) }, cancelled: () => cancelled };
}

test("an abort ends a body that stalls after its headers, however it is read", async () => {
    const reads: ((answer: Response) => Promise<unknown>)[] = [answer => answer.text(), answer => answer.json(), answer => answer.blob(), async answer => {
        const reader = answer.body!.getReader();
        assert.equal(new TextDecoder().decode((await reader.read()).value), "part");
        return reader.read();
    }];
    for (const read of reads) {
        const { scope, cancelled } = stalledFetch("part");
        installBodyAbortShim(scope);
        const abort = new AbortController();
        const answer = await scope.fetch("/stalled", { signal: abort.signal });
        assert.equal(answer.status, 206);
        assert.equal(answer.headers.get("ETag"), "one");
        const reading = read(answer);
        await delay(5);
        abort.abort();
        await assert.rejects(Promise.race([reading, delay(500)]), { name: "AbortError" });
        assert.equal(cancelled(), true, "the download stops too");
    }
});

test("a body nobody aborts arrives whole, an empty answer stays empty, and a reader can still cancel", async () => {
    const scope: { fetch: typeof fetch } = { fetch: async () => new Response("whole", { status: 404 }) };
    installBodyAbortShim(scope);
    const signal = new AbortController().signal;
    const answer = await scope.fetch("/", { signal });
    assert.equal(answer.ok, false);
    assert.equal(await answer.text(), "whole");
    const empty: { fetch: typeof fetch } = { fetch: async () => new Response(null, { status: 204 }) };
    installBodyAbortShim(empty);
    assert.equal((await empty.fetch("/", { signal })).status, 204);
    const stalled = stalledFetch();
    installBodyAbortShim(stalled.scope);
    await (await stalled.scope.fetch("/", { signal })).body!.cancel();
    assert.equal(stalled.cancelled(), true);
});

test("a body that breaks off fails for its reader, and a later abort has nothing left to end", async () => {
    let drop: ReadableStreamDefaultController | undefined;
    const scope: { fetch: typeof fetch } = { fetch: async () => new Response(new ReadableStream({ start(controller) { drop = controller; } })) };
    installBodyAbortShim(scope);
    const abort = new AbortController();
    const reading = (await scope.fetch("/", { signal: abort.signal })).text();
    await delay(5);
    drop!.error(new TypeError("network"));
    await assert.rejects(reading, { message: "network" });
    // Chromium 63 throws when an ended stream is told to fail again.
    assert.equal(getEventListeners(abort.signal, "abort").length, 0);
});

test("replaceChildren swaps every child for the given ones", () => {
    const { make } = oldPage();
    const list = make(), kept = make();
    list.append(make(), "old", make());
    list.replaceChildren(kept, "new");
    assert.deepEqual(list.children, [kept, "new"]);
    list.replaceChildren();
    assert.deepEqual(list.children, []);
});

test("toggleAttribute flips or forces an attribute and says whether it is there", () => {
    const { make } = oldPage();
    const node = make();
    assert.equal(node.toggleAttribute("data-on"), true);
    assert.equal(node.toggleAttribute("data-on", true), true);
    assert.equal(node.hasAttribute("data-on"), true);
    assert.equal(node.toggleAttribute("data-on"), false);
    assert.equal(node.toggleAttribute("data-on", false), false);
    assert.equal(node.hasAttribute("data-on"), false);
});

test("an inert page gives up the remote's focus and refuses it until it is active again", () => {
    const { make, active } = oldPage();
    const page = make(), button = make(), dialog = make();
    page.append(button);
    active(button);
    assert.equal(page.inert, false);
    page.inert = true;
    assert.equal(page.hasAttribute("inert"), true);
    assert.equal(button.blurred, 1);
    button.focus();
    assert.equal(button.focused, 0, "nothing behind the dialog takes focus");
    dialog.focus();
    assert.equal(dialog.focused, 1);
    page.inert = false;
    assert.equal(page.hasAttribute("inert"), false);
    button.focus();
    assert.equal(button.focused, 1);
});

test("focus with preventScroll stays put on an engine that scrolls anyway, and leaves the app's own scrolling alone", () => {
    const page = (knows: boolean): { scope: EventTarget & { scrolled: number }; make: () => HTMLElement; install: () => boolean } => {
        const scope = Object.assign(new EventTarget(), { scrolled: 0 });
        class Node_ {
            scrollLeft = 0;
            scrollTop = 0;
            parentElement: Node_ | null = null;
            focus(options?: FocusOptions): void {
                const held = knows && options?.preventScroll === true;
                // Chromium scrolls first, then tells the page.
                if (!held && this.parentElement !== null) this.parentElement.scrollTop = 500;
                scope.dispatchEvent(new Event("focus"));
                scope.dispatchEvent(new Event("focusin"));
            }
        }
        const make = (): HTMLElement => Object.assign(new Node_(), { parentElement: Object.assign(new Node_(), { scrollTop: 40 }) }) as unknown as HTMLElement;
        return { scope, make, install: () => installFocusScrollShim(Object.assign(scope, { HTMLElement: Node_, document: { createElement: () => new Node_() as unknown as HTMLElement } })) };
    };
    const old = page(false);
    assert.equal(old.install(), true);
    const row = old.make();
    row.focus({ preventScroll: true });
    assert.equal(row.parentElement?.scrollTop, 40);
    row.focus();
    assert.equal(row.parentElement?.scrollTop, 500, "a plain focus still reveals the element");
    const own = old.make();
    old.scope.addEventListener("focusin", () => { if (own.parentElement !== null) own.parentElement.scrollTop = 90; });
    own.focus({ preventScroll: true });
    assert.equal(own.parentElement?.scrollTop, 90, "a handler that scrolls on purpose has the last word");
    assert.equal(page(true).install(), false);
});

test("decode settles with the image's own load", async () => {
    const { image: FakeImage } = oldPage();
    const loaded = Object.assign(new FakeImage(), { complete: true, naturalWidth: 10 });
    await loaded.decode();
    await assert.rejects(Object.assign(new FakeImage(), { complete: true }).decode(), "a finished image with no pixels is broken");
    const loading = new FakeImage(), pending = loading.decode();
    loading.dispatchEvent(new Event("load"));
    await pending;
    const broken = new FakeImage(), failing = broken.decode();
    broken.dispatchEvent(new Event("error"));
    await assert.rejects(failing);
});
