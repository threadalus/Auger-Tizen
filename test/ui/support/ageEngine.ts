import type { Page } from "playwright";

/** Takes away what the engines of Tizen 4.0 to 7.0 lack, so the packaged app picks and runs its lowered bundle. */
export async function ageEngine(page: Page): Promise<void> {
    await page.addInitScript(() => {
        const drop = (from: object, ...names: string[]): void => { for (const name of names) Reflect.deleteProperty(from, name); };
        drop(Object, "hasOwn", "fromEntries");
        drop(Array.prototype, "at", "flat", "flatMap", "findLast", "findLastIndex");
        drop(String.prototype, "padStart", "padEnd", "at", "replaceAll", "matchAll");
        drop(Promise, "allSettled", "any");
        drop(Promise.prototype, "finally");
        const Params = URLSearchParams;
        window.URLSearchParams = class extends Params {
            constructor(input?: ConstructorParameters<typeof Params>[0]) {
                super(input === undefined ? "" : String(input));
            }
        };
        drop(DOMTokenList.prototype, "replace");
        drop(IntersectionObserverEntry.prototype, "isIntersecting");
        drop(window, "DOMRect", "DOMMatrixReadOnly");
        drop(Intl, "PluralRules", "Locale");
        drop(Intl.NumberFormat.prototype, "formatToParts");
        drop(Intl.DateTimeFormat.prototype, "formatToParts");
        drop(Element.prototype, "replaceChildren", "toggleAttribute");
        drop(HTMLImageElement.prototype, "decode");
        drop(window, "IntersectionObserver", "ResizeObserver", "AbortController", "AbortSignal", "queueMicrotask", "structuredClone", "OffscreenCanvas");
        drop(Request.prototype, "signal");
        const supports = CSS.supports.bind(CSS);
        CSS.supports = (...query: [string] | [string, string]) => !String(query[0]).startsWith("selector(") && (supports as (...each: string[]) => boolean)(...query);
        // Before Chromium 86 a right-to-left row counts from its far end down to 0.
        const scroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollLeft")!;
        const past = (node: Element): number => getComputedStyle(node).direction === "rtl" ? node.scrollWidth - node.clientWidth : 0;
        Object.defineProperty(Element.prototype, "scrollLeft", { configurable: true, get(this: Element) { return scroll.get!.call(this) as number + past(this); }, set(this: Element, left: number) { scroll.set!.call(this, left - past(this)); } });
        // Chromium 56 ignores the two styles and prints its default numeric date.
        const Native = Intl.DateTimeFormat;
        Object.defineProperty(Intl, "DateTimeFormat", { configurable: true, writable: true, value: new Proxy(Native, {
            construct: (target, [tag, options]: [string | undefined, Intl.DateTimeFormatOptions | undefined]) => {
                const { dateStyle: _date, timeStyle: _time, ...rest } = options ?? {};
                return new target(tag, rest);
            },
        }) });
    });
}
