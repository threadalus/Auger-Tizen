import "core-js/actual/global-this.js";
import "core-js/actual/symbol/async-iterator.js";
import "core-js/actual/array/at.js";
import "core-js/actual/array/flat.js";
import "core-js/actual/array/flat-map.js";
// V8 before 7.0 does not keep the order of equal items in longer lists.
import "core-js/actual/array/sort.js";
import "core-js/actual/object/from-entries.js";
import "core-js/actual/object/has-own.js";
import "core-js/actual/string/match-all.js";
import "core-js/actual/string/replace-all.js";
import "core-js/actual/string/pad-start.js";
import "core-js/actual/string/pad-end.js";
import "core-js/actual/promise/finally.js";
import "core-js/actual/string/trim-end.js";
import "core-js/actual/string/trim-start.js";
import "core-js/actual/promise/all-settled.js";
import "core-js/actual/queue-microtask.js";
import "abortcontroller-polyfill/dist/polyfill-patch-fetch.js";
import "@formatjs/intl-locale/polyfill.js";
import { holdScroll } from "../ui/inlineAxis.ts";

/** The styles src/ asks for: medium and long dates, short times. */
function writtenOut(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions {
    const { dateStyle, timeStyle, hourCycle, ...rest } = options;
    return {
        ...(dateStyle === undefined ? {} : { year: "numeric", month: dateStyle === "long" ? "long" : "short", day: "numeric" }),
        ...(timeStyle === undefined ? {} : { hour: "2-digit", minute: "2-digit" }),
        ...(hourCycle === undefined ? {} : { hour12: hourCycle === "h11" || hourCycle === "h12" }),
        ...rest,
    };
}

/** Chromium before 76 ignores `dateStyle`, `timeStyle` and `hourCycle` without an error, so a time prints as a date. */
export function installDateTimeStyleShim(intl: { DateTimeFormat: Intl.DateTimeFormatConstructor }): boolean {
    const Native = intl.DateTimeFormat;
    const sample = new Native("en", { timeStyle: "short", timeZone: "UTC" });
    if (sample.format(0).includes(":")) return false;
    // shortcut: keep the formatted date intact before Chromium 57. The programme clock falls back to the zone ID.
    if (typeof sample.formatToParts !== "function") {
        Object.defineProperty(Object.getPrototypeOf(sample), "formatToParts", {
            value(this: Intl.DateTimeFormat, date: Date | number) { return [{ type: "literal", value: this.format(date) }]; },
        });
    }
    const Shim = function (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
        return new Native(locales, options === undefined ? undefined : writtenOut(options));
    };
    Shim.prototype = Native.prototype;
    Shim.supportedLocalesOf = Native.supportedLocalesOf.bind(Native);
    intl.DateTimeFormat = Shim as unknown as Intl.DateTimeFormatConstructor;
    return true;
}

/** Only integer cardinal counts from the shipped catalogs need plural rules before Chromium 63. */
export class CountRules {
    private readonly language: string;
    constructor(locale: string) {
        this.language = new Intl.Locale(locale).language;
    }

    select(value: number): Intl.LDMLPluralRule {
        const n = Math.abs(value), last = n % 10, pair = n % 100;
        switch (this.language) {
            case "ja": case "ko": case "zh": return "other";
            case "ar":
                if (n < 3) return n === 0 ? "zero" : n === 1 ? "one" : "two";
                return pair < 3 ? "other" : pair < 11 ? "few" : "many";
            case "cs": return n === 1 ? "one" : n >= 2 && n <= 4 ? "few" : "other";
            case "hr": case "pl": case "ru": case "uk":
                if (this.language === "pl" ? n === 1 : last === 1 && pair !== 11) return "one";
                if (last >= 2 && last <= 4 && (pair < 12 || pair > 14)) return "few";
                return this.language === "hr" ? "other" : "many";
            case "es": case "fr": case "it": case "pt":
                if (n === 0 && (this.language === "fr" || this.language === "pt")) return "one";
                if (n > 0 && n % 1_000_000 === 0) return "many";
        }
        return n === 1 ? "one" : "other";
    }
}

interface NumberFormatHost { format(value: number): string; formatToParts?: (value: number) => Intl.NumberFormatPart[] }

/** shortcut: grouping marks stay inside the integer part; split them when a caller reads them. */
export function installNumberFormatPartsShim(proto: NumberFormatHost): boolean {
    if (typeof proto.formatToParts === "function") return false;
    proto.formatToParts = function (this: NumberFormatHost, value: number): Intl.NumberFormatPart[] {
        const text = this.format(value);
        const decimal = /^\p{Nd}+(\P{Nd}+)\p{Nd}+$/u.exec(this.format(1.1))?.[1];
        const at = decimal === undefined ? -1 : text.lastIndexOf(decimal);
        if (decimal === undefined || at < 0) return [{ type: "integer", value: text }];
        return [{ type: "integer", value: text.slice(0, at) }, { type: "decimal", value: decimal }, { type: "fraction", value: text.slice(at + decimal.length) }];
    };
    return true;
}

interface ResizeHost extends Pick<EventTarget, "addEventListener" | "removeEventListener"> {
    ResizeObserver?: typeof ResizeObserver | undefined;
    readonly document: { readonly fonts?: Pick<EventTarget, "addEventListener" | "removeEventListener"> };
}

/** shortcut: reports on first sight, when fonts land and when the window resizes; it does not measure each element. The one user, the accounts list, needs no more. */
export function installResizeObserverShim(scope: ResizeHost): boolean {
    if (scope.ResizeObserver !== undefined) return false;
    class Shim {
        private readonly report: () => void;
        private pending: ReturnType<typeof setTimeout> | undefined;
        private watching = false;
        constructor(callback: ResizeObserverCallback) {
            this.report = () => callback([], this as unknown as ResizeObserver);
        }
        observe(): void {
            this.pending ??= setTimeout(() => { this.pending = undefined; this.report(); }, 0);
            if (this.watching) return;
            this.watching = true;
            scope.document.fonts?.addEventListener("loadingdone", this.report);
            scope.addEventListener("resize", this.report);
        }
        disconnect(): void {
            clearTimeout(this.pending);
            this.pending = undefined;
            this.watching = false;
            scope.document.fonts?.removeEventListener("loadingdone", this.report);
            scope.removeEventListener("resize", this.report);
        }
    }
    scope.ResizeObserver = Shim as unknown as typeof ResizeObserver;
    return true;
}

interface IntersectionHost extends Pick<Window, "innerWidth" | "innerHeight" | "addEventListener" | "removeEventListener"> {
    IntersectionObserver?: typeof IntersectionObserver | undefined;
}

type IntersectionState = { connected: boolean; visible: boolean | undefined };

export function installIntersectionObserverShim(scope: IntersectionHost): boolean {
    if (scope.IntersectionObserver !== undefined) return false;
    class Shim {
        private readonly targets = new Map<Element, IntersectionState>();
        private readonly callback: IntersectionObserverCallback;
        private readonly root: Element | null;
        private readonly margins: string[];
        private pending: ReturnType<typeof setTimeout> | undefined;

        constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
            this.callback = callback;
            this.root = options.root && "getBoundingClientRect" in options.root ? options.root : null;
            this.margins = (options.rootMargin ?? "0px").trim().split(/\s+/);
        }

        private readonly schedule = (): void => {
            this.pending ??= setTimeout(() => this.check(), 0);
        };

        private check(): void {
            this.pending = undefined;
            const bounds = this.root?.getBoundingClientRect() ?? {
                top: 0, left: 0, right: scope.innerWidth, bottom: scope.innerHeight, width: scope.innerWidth,
            };
            const [top = 0, right = top, bottom = top, left = right] = this.margins.map(value =>
                Number.parseFloat(value) * (value.endsWith("%") ? bounds.width / 100 : 1));
            const entries: IntersectionObserverEntry[] = [];
            for (const [target, state] of this.targets) {
                const connected = target.isConnected !== false;
                if (!connected && state.connected) {
                    if (state.visible === true) entries.push({ target, isIntersecting: false, intersectionRatio: 0 } as IntersectionObserverEntry);
                    this.targets.delete(target);
                    continue;
                }
                if (connected) state.connected = true;
                const rect = connected ? target.getBoundingClientRect() : undefined;
                let intersectionRatio = 0;
                if (rect && rect.width > 0 && rect.height > 0) {
                    const width = Math.min(rect.right, bounds.right + right) - Math.max(rect.left, bounds.left - left);
                    const height = Math.min(rect.bottom, bounds.bottom + bottom) - Math.max(rect.top, bounds.top - top);
                    if (width > 0 && height > 0) intersectionRatio = width * height / (rect.width * rect.height);
                }
                const isIntersecting = intersectionRatio > 0;
                if (isIntersecting === state.visible) continue;
                state.visible = isIntersecting;
                entries.push({ target, isIntersecting, intersectionRatio } as IntersectionObserverEntry);
            }
            if (entries.length) this.callback(entries, this as unknown as IntersectionObserver);
            if (!this.targets.size) this.disconnect();
        }

        observe(target: Element): void {
            if (this.targets.has(target)) return;
            if (!this.targets.size) {
                scope.addEventListener("scroll", this.schedule, true);
                scope.addEventListener("resize", this.schedule);
                this.root?.addEventListener("scroll", this.schedule);
            }
            this.targets.set(target, { connected: target.isConnected !== false, visible: undefined });
            this.schedule();
        }
        unobserve(target: Element): void {
            if (this.targets.delete(target) && !this.targets.size) this.disconnect();
        }
        disconnect(): void {
            clearTimeout(this.pending);
            this.pending = undefined;
            this.targets.clear();
            scope.removeEventListener("scroll", this.schedule, true);
            scope.removeEventListener("resize", this.schedule);
            this.root?.removeEventListener("scroll", this.schedule);
        }
        takeRecords(): IntersectionObserverEntry[] { return []; }
    }
    scope.IntersectionObserver = Shim as unknown as typeof IntersectionObserver;
    return true;
}

/** Chromium 66 to 102 have an AbortSignal without these; below 66 the polyfill above brings its own. */
export function installAbortSignalShim(signal: typeof AbortSignal | undefined, Controller: typeof AbortController): boolean {
    if (signal === undefined || (typeof signal.prototype.throwIfAborted === "function" && typeof signal.timeout === "function")) return false;
    signal.prototype.throwIfAborted ??= function (this: AbortSignal): void {
        if (this.aborted) throw new DOMException("The operation was aborted", "AbortError");
    };
    signal.timeout ??= (milliseconds: number): AbortSignal => {
        const controller = new Controller();
        setTimeout(() => controller.abort(), milliseconds);
        return controller.signal;
    };
    return true;
}

/** The abort polyfill stops listening once an answer's headers arrive, so a body that stalls would never time out. This ends it, and its download. */
export function installBodyAbortShim(scope: { fetch: typeof fetch }): void {
    const load = scope.fetch;
    scope.fetch = async (input, init) => {
        const signal = init?.signal; // Read first: the polyfill deletes it.
        const answer = await load(input, init);
        if (!signal || answer.body === null || [204, 205, 304].includes(answer.status)) return answer;
        const reader = answer.body.getReader();
        let ended = false, release = (): void => undefined;
        const end = (): void => { ended = true; release(); };
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                const stop = (): void => {
                    end();
                    controller.error(new DOMException("The operation was aborted", "AbortError"));
                    void reader.cancel().catch(() => undefined);
                };
                signal.addEventListener("abort", stop, { once: true });
                release = () => signal.removeEventListener("abort", stop);
                if (signal.aborted) stop();
            },
            async pull(controller) {
                const part = await reader.read().catch((reason: unknown) => { end(); throw reason; });
                if (ended) return;
                if (!part.done) { controller.enqueue(part.value); return; }
                end();
                controller.close();
            },
            cancel(reason) { end(); return reader.cancel(reason); },
        }, { highWaterMark: 0 });
        return new Response(body, answer);
    };
}

interface DomHost {
    readonly document: { readonly activeElement: unknown };
    readonly Element: { readonly prototype: object };
    readonly Document: { readonly prototype: object };
    readonly DocumentFragment: { readonly prototype: object };
    readonly HTMLElement: { readonly prototype: object };
    readonly HTMLImageElement: { readonly prototype: object };
}

function add(prototype: object, name: string, value: unknown): void {
    if (!(name in prototype)) Object.defineProperty(prototype, name, { configurable: true, writable: true, value });
}

export function installDomShims(scope: DomHost): void {
    for (const { prototype } of [scope.Element, scope.Document, scope.DocumentFragment]) {
        add(prototype, "replaceChildren", function (this: Element, ...nodes: (Node | string)[]): void {
            while (this.firstChild !== null) this.removeChild(this.firstChild);
            this.append(...nodes);
        });
    }
    add(scope.Element.prototype, "toggleAttribute", function (this: Element, name: string, force = !this.hasAttribute(name)): boolean {
        if (!force) this.removeAttribute(name);
        else if (!this.hasAttribute(name)) this.setAttribute(name, "");
        return force;
    });
    add(scope.HTMLImageElement.prototype, "decode", function (this: HTMLImageElement): Promise<void> {
        return new Promise((resolve, reject) => {
            const broken = (): void => reject(new DOMException("The source image cannot be decoded", "EncodingError"));
            if (this.complete) { if (this.naturalWidth > 0) resolve(); else broken(); return; }
            this.addEventListener("load", () => resolve(), { once: true });
            this.addEventListener("error", broken, { once: true });
        });
    });
    installInert(scope);
}

interface FocusHost extends Pick<EventTarget, "addEventListener" | "removeEventListener"> {
    readonly HTMLElement: { readonly prototype: object };
    readonly document: { createElement(name: string): HTMLElement };
}

/** Chromium 63 scrolls to whatever takes focus even when asked not to. */
export function installFocusScrollShim(scope: FocusHost): boolean {
    let asked = false;
    scope.document.createElement("div").focus({ get preventScroll() { asked = true; return true; } });
    if (asked) return false;
    const prototype = scope.HTMLElement.prototype as HTMLElement, focus = prototype.focus;
    prototype.focus = function (this: HTMLElement, options?: FocusOptions): void {
        if (options?.preventScroll !== true) { focus.call(this, options); return; }
        const putBack = holdScroll(this);
        let restored = false;
        const restore = (): void => { restored = true; putBack(); };
        // The engine scrolls before it tells anyone, so this runs ahead of the app's own focus handlers, which may scroll on purpose.
        scope.addEventListener("focus", restore, { capture: true, once: true });
        focus.call(this, options);
        scope.removeEventListener("focus", restore, { capture: true });
        if (!restored) restore();
    };
    return true;
}

/**
 * Before Chromium 86 a right-to-left scroller's `scrollLeft` counts down to 0 at its far end. The standard, and src/, has 0 at its
 * start and runs negative from there.
 */
export function installRightToLeftScrollShim(scope: { readonly document: Document; readonly Element: typeof Element }): boolean {
    const prototype = scope.Element.prototype, native = Object.getOwnPropertyDescriptor(prototype, "scrollLeft");
    const get = native?.get, set = native?.set;
    if (get === undefined || set === undefined) return false;
    const probe = scope.document.createElement("div");
    probe.style.cssText = "position: fixed; width: 1px; height: 1px; overflow: hidden; direction: rtl";
    probe.appendChild(scope.document.createElement("div")).style.cssText = "width: 9px; height: 1px";
    scope.document.body.appendChild(probe);
    const fromFarEnd = get.call(probe) > 0;
    probe.remove();
    if (!fromFarEnd) return false;
    const start = (node: Element): number => getComputedStyle(node).direction === "rtl" ? node.scrollWidth - node.clientWidth : 0;
    Object.defineProperty(prototype, "scrollLeft", {
        ...native,
        get(this: Element) { return get.call(this) - start(this); },
        set(this: Element, left: number) { set.call(this, left + start(this)); },
    });
    return true;
}

/** Chromium 63 has no OffscreenCanvas, which Performance Mode shrinks artwork with. A canvas on no page does the same there. */
export function installOffscreenCanvasShim(scope: { readonly document: Document; OffscreenCanvas?: unknown }): boolean {
    if (scope.OffscreenCanvas !== undefined) return false;
    scope.OffscreenCanvas = function (width: number, height: number) {
        const canvas = scope.document.createElement("canvas");
        return Object.assign(canvas, { width, height, convertToBlob: (options: ImageEncodeOptions = {}) => new Promise<Blob>((resolve, reject) => {
            canvas.toBlob(blob => { if (blob === null) reject(new Error("Canvas not encoded")); else resolve(blob); }, options.type, options.quality);
        }) });
    };
    return true;
}

/** Chromium before 102 has no `inert`: a page behind a dialog would keep the remote's focus. */
function installInert(scope: DomHost): void {
    const prototype = scope.HTMLElement.prototype as HTMLElement;
    if (Reflect.has(prototype, "inert")) return;
    const focus = prototype.focus;
    prototype.focus = function (this: HTMLElement, options?: FocusOptions): void {
        if (this.closest("[inert]") === null) focus.call(this, options);
    };
    Object.defineProperty(prototype, "inert", {
        configurable: true,
        get(this: HTMLElement): boolean { return this.hasAttribute("inert"); },
        set(this: HTMLElement, value: boolean) {
            if (!value) { this.removeAttribute("inert"); return; }
            this.setAttribute("inert", "");
            const active = scope.document.activeElement as HTMLElement | null;
            if (active !== null && this.contains(active)) active.blur();
        },
    });
}

if (!("PluralRules" in Intl)) Object.defineProperty(Intl, "PluralRules", { value: CountRules });
installDateTimeStyleShim(Intl);
installNumberFormatPartsShim(Intl.NumberFormat.prototype);
installAbortSignalShim(AbortSignal, AbortController);
if (typeof window !== "undefined") {
    // Before Chromium 61 a record becomes the query "[object Object]". Keep the TV's native URL parser.
    if (new URLSearchParams({ limit: "1" }).get("limit") !== "1") {
        window.URLSearchParams = class extends URLSearchParams {
            constructor(input?: ConstructorParameters<typeof URLSearchParams>[0]) {
                const record = input !== null && typeof input === "object" && !(Symbol.iterator in input);
                super(record ? "" : input);
                if (record) for (const [name, value] of Object.entries(input)) this.append(name, value);
            }
        };
    }
    add(DOMTokenList.prototype, "replace", function (this: DOMTokenList, from: string, to: string): boolean {
        if (!this.contains(from)) return false;
        this.remove(from);
        this.add(to);
        return true;
    });
    if (typeof IntersectionObserverEntry !== "undefined" && !("isIntersecting" in IntersectionObserverEntry.prototype)) {
        Object.defineProperty(IntersectionObserverEntry.prototype, "isIntersecting", {
            get(this: IntersectionObserverEntry) { return this.intersectionRatio > 0; },
        });
    }
    add(window, "DOMMatrixReadOnly", window.WebKitCSSMatrix);
    // The focus and scrolling code uses positive-size rectangles and the older ClientRect only has left and top.
    if (typeof DOMRect === "undefined") {
        const rect = document.documentElement.getBoundingClientRect();
        if (!("x" in rect)) Object.defineProperties(Object.getPrototypeOf(rect), {
            x: { get(this: DOMRect) { return this.left; } },
            y: { get(this: DOMRect) { return this.top; } },
        });
        add(window, "DOMRect", function (x: number, y: number, width: number, height: number) {
            return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
        });
    }
    // Chromium 66 brought abortable requests, and with them this property.
    if (!("signal" in Request.prototype)) installBodyAbortShim(window);
    installResizeObserverShim(window);
    installIntersectionObserverShim(window);
    installFocusScrollShim(window);
    installRightToLeftScrollShim(window);
    installOffscreenCanvasShim(window);
    installDomShims(window);
}
