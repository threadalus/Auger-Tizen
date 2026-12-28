import { readFileSync, writeFileSync } from "node:fs";
import postcss, { type AtRule, type Declaration, type Root, type Rule } from "postcss";
import parser from "postcss-selector-parser";
import { STRETCH_RANGE, stretchOf } from "./lower-font.ts";

type Weight = readonly [ids: number, classes: number, tags: number];

const HEAVIER_CLASS = ":not(.tz-)", HEAVIER_TAG = ":not(tz-)";
/** f: in a flex container, r: it runs along the line, a: in its flow, p: something comes before it, g: its gap, m and a: its own margins. */
const OWN_DEFAULTS = "--tz-f: 0; --tz-r: 1; --tz-a: 1; --tz-p: 0; --tz-gx: 0px; --tz-gy: 0px; --tz-ms: 0px; --tz-mt: 0px; --tz-as: initial; --tz-at: initial";
const GAP = "var(--tz-p) * var(--tz-a) * var(--tz-f)";
const SPACED = `-webkit-margin-start: var(--tz-as, calc(var(--tz-ms) + ${GAP} * var(--tz-r) * var(--tz-gx))) !important; `
    + `margin-top: var(--tz-at, calc(var(--tz-mt) + ${GAP} * (1 - var(--tz-r)) * var(--tz-gy))) !important`;
/**
 * Text beside elements is a flex item no selector reaches, so the page script marks the elements after (`tz-at`) and before (`tz-bt`) it.
 * An `auto` margin has no room for a gap either, so the element before it (`tz-ba`) leaves that one too.
 */
const PLACES = `:not([hidden]) ~ *, .tz-at { --tz-p: 1 }
.tz-bt, .tz-ba { -webkit-margin-end: calc(var(--tz-f) * var(--tz-r) * var(--tz-gx)) !important; margin-bottom: calc(var(--tz-f) * (1 - var(--tz-r)) * var(--tz-gy)) !important }`;
/** True below Chromium 84, the release that added both flex `gap` and this property without its prefix. */
const NO_FLEX_GAP = "not (appearance: none)";

function selectorsOf(text: string): parser.Selector[] {
    return parser().astSync(text).nodes;
}

function total(weights: readonly Weight[]): Weight {
    return weights.reduce<Weight>((sum, weight) => [sum[0] + weight[0], sum[1] + weight[1], sum[2] + weight[2]], [0, 0, 0]);
}

function heaviest(weights: readonly Weight[]): Weight {
    return weights.reduce<Weight>((best, weight) => (weight[0] - best[0] || weight[1] - best[1] || weight[2] - best[2]) > 0 ? weight : best, [0, 0, 0]);
}

function weigh(node: parser.Node): Weight {
    if (node.type === "selector") return total(node.nodes.map(weigh));
    if (node.type === "id") return [1, 0, 0];
    if (node.type === "class" || node.type === "attribute") return [0, 1, 0];
    if (node.type === "tag") return [0, 0, 1];
    if (node.type !== "pseudo") return [0, 0, 0];
    if (node.value === ":where") return [0, 0, 0];
    if (node.value.startsWith("::")) return [0, 0, 1];
    return node.nodes.length > 0 ? heaviest(node.nodes.map(weigh)) : [0, 1, 0];
}

const text = (nodes: readonly parser.Node[]): string => nodes.map(String).join("");
const isChoice = (node: parser.Node): boolean => node.type === "pseudo" && (node.value === ":is" || node.value === ":where");

/** Where the compound holding `index` starts and ends. */
function compoundAround(nodes: readonly parser.Node[], index: number): readonly [number, number] {
    let start = index, end = index + 1;
    while (start > 0 && nodes[start - 1]?.type !== "combinator") start--;
    while (end < nodes.length && nodes[end]?.type !== "combinator") end++;
    return [start, end];
}

/** One selector per choice of every `:is()` and `:where()`, each weighing what the longhand weighed. `:where()` cannot be made weightless. */
export function expandIs(selector: string): string[] {
    return selectorsOf(selector).flatMap(parsed => {
        for (const node of parsed.nodes) {
            if (node.type !== "pseudo" || isChoice(node) || node.nodes.length === 0) continue;
            const inside = node.nodes.flatMap(each => expandIs(String(each).trim()));
            node.replaceWith(parser.pseudo({ value: `${node.value}(${inside.join(", ")})` }));
        }
        const nodes = selectorsOf(String(parsed).trim())[0]?.nodes ?? [], index = nodes.findIndex(isChoice);
        const choice = nodes[index];
        if (choice?.type !== "pseudo") return [text(nodes)];
        const [start, end] = compoundAround(nodes, index), before = nodes.slice(0, start);
        const most = choice.value === ":is" ? weigh(choice) : undefined;
        return choice.nodes.flatMap(argument => {
            const parts = selectorsOf(String(argument).trim())[0]?.nodes ?? [];
            const last = parts.map(node => node.type).lastIndexOf("combinator") + 1, lead = text(parts.slice(0, last));
            const own = weigh(argument), short = most === undefined ? 0 : most[1] - own[1];
            const padding = short > 0 ? HEAVIER_CLASS.repeat(short) : short === 0 && most !== undefined ? HEAVIER_TAG.repeat(Math.max(0, most[2] - own[2])) : "";
            const others = [...nodes.slice(start, index), ...nodes.slice(index + 1, end)], chosen = parts.slice(last);
            const tags = [...new Set([...others, ...chosen].filter(node => node.type === "tag").map(String))];
            if (tags.length > 1) return [];
            const simple = (list: readonly parser.Node[]): string => text(list.filter(node => node.type !== "tag" && node.type !== "universal"));
            const compound = (tags[0] ?? "") + simple(nodes.slice(start, index)) + simple(chosen) + padding + simple(nodes.slice(index + 1, end)) || "*";
            const after = text(nodes.slice(end)), ahead = text(before);
            if (lead === "" || ahead === "") return expandIs(ahead + lead + compound + after);
            if (String(nodes[start - 1]).trim() !== "") throw new Error(`Cannot expand ${selector}`);
            // The choice's own ancestor may sit inside or outside what comes before it. Nothing sits outside the page.
            const outside = /^(html|:root)/.test(ahead) ? [] : expandIs(`${lead}${ahead}${compound}${after}`);
            return [...expandIs(ahead + lead + compound + after), ...outside];
        });
    });
}

/** What the page script keeps in step: `[where, what it must hold, class]` and `[needed root, selector, but not, class]`. */
class PageClasses {
    readonly has: (readonly [string, string, string])[] = [];
    readonly inside: (readonly [string, string, string, string])[] = [];

    holding(where: string, query: string): string {
        const known = this.has.find(record => record[0] === where && record[1] === query);
        if (known !== undefined) return known[2];
        const name = `tz-has-${this.has.length}`;
        this.has.push([where, query, name]);
        return name;
    }

    matching(selector: string, unless = ""): string {
        const known = this.inside.find(record => record[1] === selector && record[2] === unless);
        if (known !== undefined) return known[3];
        const name = `tz-in-${this.inside.length}`;
        this.inside.push([/^:root[^\s>+~]*/.exec(selector)?.[0] ?? "", selector, unless, name]);
        return name;
    }
}

/** `:where()` adds no weight, which no older selector can say. The page marks what the whole selector matches with one class instead. */
function lowerWeightless(selector: string, page: PageClasses): string {
    const unless = new Set<string>();
    const matched = expandIs(selector).map(each => (selectorsOf(each)[0]?.nodes ?? []).map(node => {
        const argument = node.type === "pseudo" && node.value === ":not" ? node.nodes[0] : undefined;
        if (argument === undefined || argument.nodes.length === 1) return String(node);
        unless.add(String(argument).trim());
        return "";
    }).join(""));
    if (unless.size > 1) throw new Error(`Cannot mark ${selector}`);
    const weight = weigh(selectorsOf(selector)[0] ?? parser.selector({ value: "" }));
    return `.${page.matching(matched.join(", "), [...unless][0])}`.repeat(Math.max(1, weight[1]));
}

function hasQuery(node: parser.Pseudo): string {
    return node.nodes.map(each => String(each).trim()).map(query => query.startsWith("+") ? query : `:scope ${query}`).join(", ");
}

function lowerSelector(selector: string, page: PageClasses): string {
    const nodes = selectorsOf(selector)[0]?.nodes ?? [];
    const asHas = (node: parser.Node | undefined): parser.Pseudo | undefined => node?.type === "pseudo" && node.value === ":has" ? node : undefined;
    const holdsHas = (node: parser.Node): boolean => node.type === "pseudo" && (node.value === ":has" || node.nodes.some(each => asHas(each.nodes[0]) !== undefined));
    return nodes.map((node, index) => {
        if (node.type !== "pseudo" || node.nodes.length === 0) return String(node);
        const [start, end] = compoundAround(nodes, index);
        const where = text(nodes.slice(start, end).filter(each => !holdsHas(each) && !String(each).startsWith("::"))) || "*";
        if (node.value === ":has") return `.${page.holding(where, hasQuery(node))}`.repeat(Math.max(1, weigh(node)[1]));
        if (node.value !== ":not") return String(node);
        const [first, ...more] = node.nodes, held = asHas(first?.nodes[0]);
        if (more.length === 0 && held !== undefined) return `:not(.${page.holding(where, hasQuery(held))})`;
        if (more.length === 0 && first?.nodes.length === 1) return `:not(${String(first).trim()})`;
        const [, classes, tags] = weigh(node);
        return `:not(.${page.matching(node.nodes.map(each => String(each).trim()).join(", "))})`.repeat(Math.max(1, classes)) + HEAVIER_TAG.repeat(tags);
    }).join("");
}

/** Splits a value where `separator` is outside brackets. */
function split(value: string, separator: "space" | "comma"): string[] {
    return separator === "space" ? postcss.list.space(value) : postcss.list.comma(value);
}

const length = (value: string | undefined): string => value === undefined || value === "" || value === "0" || value === "normal" ? "0px" : value;
const sides = (value: string): readonly [string, string] => { const [first = "", second = first] = split(value, "space"); return [first, second]; };

const RENAMED: Readonly<Record<string, readonly string[]>> = {
    "margin-inline-end": ["-webkit-margin-end"], "margin-inline-start": ["-webkit-margin-start"], "margin-block-start": ["margin-top"], "margin-block-end": ["margin-bottom"],
    "padding-inline-start": ["-webkit-padding-start"], "padding-inline-end": ["-webkit-padding-end"], "padding-block-start": ["padding-top"], "padding-block-end": ["padding-bottom"],
    "border-inline-start": ["-webkit-border-start"], "border-inline-end": ["-webkit-border-end"], "border-block-start": ["border-top"], "border-block-end": ["border-bottom"],
    "inset-block-start": ["top"], "inset-block-end": ["bottom"], "border-inline": ["-webkit-border-start", "-webkit-border-end"], "border-block": ["border-top", "border-bottom"],
    "gap": ["grid-gap"], "row-gap": ["grid-row-gap"], "column-gap": ["grid-column-gap"],
};
const PAIRS: Readonly<Record<string, readonly [string, string]>> = {
    "margin-inline": ["-webkit-margin-start", "-webkit-margin-end"], "margin-block": ["margin-top", "margin-bottom"],
    "padding-inline": ["-webkit-padding-start", "-webkit-padding-end"], "padding-block": ["padding-top", "padding-bottom"], "inset-block": ["top", "bottom"],
};
/** Chromium 56 animates a logical margin only under its physical names. */
const ANIMATED: Readonly<Record<string, string>> = { "scale": "transform", "translate": "transform", "margin-inline-start": "margin-left margin-right", "margin-inline-end": "margin-right margin-left" };

/** The space under a card's artwork, and the artwork height of a row that does not name its own. */
const CAPTION_GAP = "--card-caption-gap", ART_HEIGHT = "--card-art-height", ROW_ART_HEIGHT = "312px";
/** Whether a focused card's artwork, 1.05 times its size, comes within 8px of the caption, which browse.css then moves down. */
const captionMoves = (gap: string, art: string): boolean => Number(/(\d+)px/.exec(art)?.[1]) * 0.025 + 8 > Number.parseFloat(gap);

/** The shape of Inter for a size, which lower-font.ts ties to `font-stretch`. A size that is not a plain number keeps its parent's shape. */
function shapeOf(prop: string, value: string, capScale: number): string | undefined {
    const size = prop === "font-size" ? value : prop === "font" ? /[\d.]+px(?=\/)/.exec(value)?.[0] : undefined;
    const [, plain, scaled] = /^(?:([\d.]+)px|calc\(([\d.]+)px \* var\(--silo-sf-cap-scale\)\))$/.exec(size ?? "") ?? [];
    const px = plain === undefined ? Number(scaled) * capScale : Number(plain);
    return px > 0 ? stretchOf(px) : undefined;
}

function lowerValue(declaration: Declaration): string {
    let value = declaration.value.replace(/(?<![\w("'-])#([\da-f]{8}|[\da-f]{4})\b/gi, (_, hex: string) => {
        const digits = hex.length === 4 ? hex.replace(/./g, "$&$&") : hex;
        const channel = (at: number) => parseInt(digits.slice(at, at + 2), 16);
        return "rgba(" + [channel(0), channel(2), channel(4), channel(6) / 255].join(", ") + ")";
    });
    if (/^transition(-property)?$/.test(declaration.prop)) {
        value = split(value, "comma").flatMap(each => {
            const [name = "", ...rest] = split(each, "space");
            return (ANIMATED[name] ?? name).split(" ").map(property => [property, ...rest].join(" "));
        }).join(", ");
    }
    value = value.replace(/circle (\d+)cqmax/g, "ellipse $1% $1%")
        // Chromium 56 has no floor at zero. See CAPTION_GAP for the one place a negative answer would show.
        .replace(/\bmax\(0px,\s*(?=.*--card-caption-gap)/g, "calc(var(--tz-cap) * ")
        .replace(/\bmax\(0px,\s*/g, "calc(");
    const unknown = /(?<![\w-])(?:min|max|clamp)\(|\d(?:[dsl]v[hwib]|v[ib]|cq\w+|lh|rlh)\b/.exec(value);
    if (unknown !== null) throw new Error(`Chromium 56 has no ${unknown[0]} in "${declaration.prop}: ${declaration.value}" and scripts/lower-css.ts has no rule for it`);
    return value;
}

/** The margins a child keeps on the two sides a gap may add to; `rtlStart` where the start side has another one right to left. */
function ownMargins(prop: string, value: string): { readonly top?: string; readonly start?: string; readonly rtlStart?: string } {
    if (prop === "margin") {
        const [top = "", right = top, , left = right] = split(value, "space");
        return { top, start: left, rtlStart: right };
    }
    if (prop === "margin-top" || prop === "margin-block-start") return { top: value };
    if (prop === "margin-block") return { top: sides(value)[0] };
    if (prop === "margin-inline") return { start: sides(value)[0] };
    if (prop === "margin-inline-start") return { start: value };
    if (prop === "margin-left") return { start: value, rtlStart: "0px" };
    return {};
}

/** The direction an element inherits, for a value that depends on it. A selector would do, but it would also outrank the rules around it. */
const DIRECTIONS = { ltr: "--tz-ltr: 1; --tz-ltr-auto: auto; --tz-rtl-auto: initial", rtl: "--tz-ltr: 0; --tz-ltr-auto: initial; --tz-rtl-auto: auto" } as const;

function own(side: "s" | "t", value: string, rtl = value): (readonly [string, string])[] {
    if (value === "auto" && rtl === "auto") return [[`--tz-a${side}`, "auto"]];
    const size = (each: string): string => each === "auto" ? "0px" : length(each);
    return [
        [`--tz-m${side}`, size(value) === size(rtl) ? size(value) : `calc(var(--tz-ltr) * ${size(value)} + (1 - var(--tz-ltr)) * ${size(rtl)})`],
        [`--tz-a${side}`, value === "auto" ? "var(--tz-ltr-auto)" : rtl === "auto" ? "var(--tz-rtl-auto)" : "initial"],
    ];
}

/** `selector` with `attribute` on each of its elements in turn. */
function carrying(selector: string, attribute: string): string[] {
    const nodes = selectorsOf(selector)[0]?.nodes ?? [];
    return nodes.flatMap((node, index) => {
        if (node.type === "combinator" || (index > 0 && nodes[index - 1]?.type !== "combinator")) return [];
        const [, end] = compoundAround(nodes, index), drawn = nodes.findIndex((each, at) => at >= index && at < end && parser.isPseudoElement(each));
        const at = drawn === -1 ? end : drawn;
        return /^(html|:root)$/.test(String(node).trim()) ? [] : [text(nodes.slice(0, at)).trimEnd() + attribute + text(nodes.slice(at))];
    });
}

/** `selector` where the nearest `dir` is right to left; `back` is a left-to-right part of a right-to-left page. */
function mirrored(selector: string, back: boolean): string {
    const root = /^(html|:root)[^\s>+~]*/.exec(selector)?.[0] ?? "";
    const under = (each: string): string => `${root}[dir="rtl"]${root === "" ? " " : ""}${each.slice(root.length)}`;
    if (!back) return [under(selector), ...carrying(selector, '[dir="rtl"]')].join(", ");
    return [under(`${root}${root === "" ? "" : " "}[dir="ltr"]${root === "" ? " " : ""}${selector.slice(root.length)}`), ...carrying(selector, '[dir="ltr"]').map(under)].join(", ");
}

const pseudoElement = (selector: string): "before" | "after" | undefined => /::?before$/.test(selector) ? "before" : /::?after$/.test(selector) ? "after" : undefined;

class Lowering {
    readonly page = new PageClasses();
    readonly grids: string[] = [];
    readonly squares = new Set<string>();
    readonly gapped = new Set<string>();
    /** What an `auto` margin pushes away from the element before it. */
    readonly pushed = new Set<string>();
    /** Rules for the children of a container, in the order of the rules for the container itself. */
    readonly #children: { readonly source: Rule; readonly css: string }[] = [];
    #capScale = NaN;
    constructor(root: Root) {
        root.walkDecls("--silo-sf-cap-scale", node => { this.#capScale = Number(node.value); });
        root.walkDecls("src", node => {
            if (!node.value.includes("InterVariable.woff2")) return;
            node.value = node.value.replace("InterVariable.woff2", "InterVariable-legacy.woff2");
            node.cloneAfter({ prop: "font-stretch", value: STRETCH_RANGE });
        });
        root.walkRules(rule => {
            if (inKeyframes(rule)) return;
            this.#selectors(rule);
            this.#container(rule);
            this.#declarations(rule);
        });
        this.#pseudoElements(root);
    }

    #selectors(rule: Rule): void {
        rule.selector = rule.selector.replaceAll(":focus-within", ".tz-focus-within").replaceAll("::placeholder", "::-webkit-input-placeholder");
        rule.selectors = [...new Set(rule.selectors.flatMap(selector => /:where\((?!\*\))/.test(selector)
            ? [lowerWeightless(selector, this.page)]
            : expandIs(selector).map(each => lowerSelector(each, this.page))))];
    }

    #spaced(source: Rule, selectors: readonly string[], declarations: readonly string[]): void {
        if (selectors.length > 0 && declarations.length > 0) this.#children.push({ source, css: `${selectors.join(", ")} { ${declarations.join("; ")} }` });
    }

    /** Before Grid (Chromium 57), wrap at the same column count the remote uses to move between rows. */
    #grid(rule: Rule, found: ReadonlyMap<string, string>): void {
        for (const prop of found.keys()) {
            if (/^grid\b/.test(prop) && !/^grid-(?:template-columns|auto-rows|(?:column-|row-)?gap)$/.test(prop)) {
                throw new Error(`Cannot lower ${prop} on ${rule.selector}`);
            }
        }
        const display = found.get("display"), template = found.get("grid-template-columns");
        if (display !== "grid" && display !== "inline-grid" && template === undefined) return;
        if (rule.parent?.type === "atrule") throw new Error(`Cannot lower a conditional grid on ${rule.selector}`);
        const flex = display === "inline-grid" ? "inline-flex" : "flex";
        if (template === undefined) {
            this.grids.push(`${rule.selector} { display: ${flex}; align-items: center; justify-content: center }`);
            return;
        }
        const repeat = /^repeat\((\d+|var\(--[\w-]+, ?\d+\)), (?:minmax\(0, 1fr\)|1fr|\d+px|calc\(.*\))\)$/.exec(template);
        const columns = repeat?.[1] ?? (template === "1fr 1fr" || template === "max-content minmax(0, 1fr)" ? "2" : undefined);
        if (columns === undefined) throw new Error(`Cannot lower grid-template-columns: ${template} on ${rule.selector}`);
        const [down, across] = sides(found.get("gap") ?? found.get("grid-gap") ?? "0px");
        const x = found.get("column-gap") ?? found.get("grid-column-gap") ?? across;
        const y = found.get("row-gap") ?? found.get("grid-row-gap") ?? down;
        this.grids.push(`${rule.selector} { display: ${flex}; flex-wrap: wrap; align-content: flex-start; --tz-cols: ${columns}; --tz-x: ${x}; --tz-y: ${y} }
${rule.selectors.map(childOf).join(", ")} { box-sizing: border-box; min-width: 0; flex: 0 0 calc(100% / var(--tz-cols) - var(--tz-x)); margin-left: calc(var(--tz-x) / 2) !important; margin-right: calc(var(--tz-x) / 2) !important; margin-bottom: var(--tz-y) !important }`);
    }

    #container(rule: Rule): void {
        const found = new Map<string, string>();
        rule.each(node => { if (node.type === "decl") found.set(node.prop, node.value); });
        this.#grid(rule, found);
        const selectors = rule.selectors.filter(selector => !selector.includes("::"));
        const display = found.get("display"), direction = found.get("flex-direction"), [down, across = down] = split(found.get("gap") ?? "", "space");
        const rows = found.get("row-gap") ?? down, columns = found.get("column-gap") ?? across;
        const wraps = found.get("flex-wrap") === "wrap" && (rows !== undefined || columns !== undefined);
        const set: string[] = [];
        if (wraps) set.push("--tz-f: 0");
        else if (display !== undefined && !/^(none|contents)$/.test(display)) set.push(`--tz-f: ${display.endsWith("flex") ? 1 : 0}`);
        if (direction !== undefined) set.push(`--tz-r: ${direction.startsWith("row") ? 1 : 0}`);
        if (columns !== undefined) set.push(`--tz-gx: ${length(columns)}`);
        if (rows !== undefined) set.push(`--tz-gy: ${length(rows)}`);
        this.#spaced(rule, selectors.map(childOf), set);
        // Before Chromium 72 a flex box in a column that overflows gives up its height, down to nothing.
        const scrolls = found.get("overflow-y") ?? split(found.get("overflow") ?? "", "space").at(-1) ?? "";
        if (direction === "column" && /auto|scroll/.test(scrolls)) rule.after(`\n${selectors.map(childOf).join(", ")} { flex-shrink: 0 }`);
        if (rows !== undefined || columns !== undefined) for (const selector of selectors) this.gapped.add(selector);
        if (!wraps) return;
        // Lines break anywhere, so every child carries the gap after it and the container gives the last one back.
        this.#spaced(rule, selectors.map(childOf), [`-webkit-margin-end: ${length(columns)} !important`, `margin-bottom: ${length(rows)} !important`]);
        if (!/clip|hidden/.test(found.get("overflow") ?? "")) {
            this.#spaced(rule, selectors, [`-webkit-margin-end: calc(-1 * ${length(columns)})`, `margin-bottom: calc(-1 * ${length(rows)})`]);
        }
    }

    #declarations(rule: Rule): void {
        const selectors = rule.selectors, rightToLeft = selectors.filter(selector => /\[dir="?rtl"?\]/.test(selector)).length > 0;
        const mirror: { readonly rtl: string[]; readonly ltr: string[] } = { rtl: [], ltr: [] };
        rule.each(node => {
            if (node.type !== "decl") return;
            const important = node.important ? " !important" : "", keep = (pairs: readonly (readonly [string, string])[]): void => {
                for (const [prop, value] of pairs) node.cloneAfter({ prop, value });
            };
            const drawn = pseudoElement(selectors[0] ?? "");
            if (drawn !== undefined && node.prop === (drawn === "before" ? "margin-inline-end" : "margin-inline-start")) keep([["--tz-me", length(node.value)]]);
            const margins = drawn === undefined ? ownMargins(node.prop, node.value) : {};
            if ([margins.start, margins.rtlStart, margins.top].includes("auto")) for (const selector of selectors) this.pushed.add(selector);
            if (margins.start !== undefined) keep(own("s", margins.start, margins.rtlStart));
            if (margins.top !== undefined) keep(own("t", margins.top));
            if (node.prop === "direction" && (node.value === "ltr" || node.value === "rtl")) keep(DIRECTIONS[node.value].split("; ").map(each => each.split(": ") as [string, string]));
            const shape = shapeOf(node.prop, node.value, this.#capScale);
            if (shape !== undefined) keep([["font-stretch", shape]]);
            if (node.prop === CAPTION_GAP) keep([["--tz-cap", captionMoves(node.value, valueOf(rule, ART_HEIGHT) ?? ROW_ART_HEIGHT) ? "1" : "0"]]);
            if (node.prop === "position" && drawn === undefined) keep([["--tz-a", /^(absolute|fixed)$/.test(node.value) ? "0" : "1"]]);
            if (node.prop === "aspect-ratio") {
                if (!/^1( \/ 1)?$/.test(node.value)) throw new Error(`Only square boxes keep their shape on Chromium 56: "${node.value}" on ${rule.selector}`);
                for (const selector of selectors) this.squares.add(selector);
            }
            const inline = /^inset-inline(-start|-end)?$/.exec(node.prop);
            if (inline === null) return lowerDeclaration(node);
            const [start, end] = split(node.value, "space"), side = inline[1];
            const near = side === "-end" ? undefined : start, far = side === "-start" ? undefined : side === "-end" ? start : end ?? start;
            const placed = (first: string, last: string): (readonly [string, string])[] => [
                ...(near === undefined ? [] : [[first, near] as const]), ...(far === undefined ? [] : [[last, far] as const]),
            ];
            const cleared = (pairs: (readonly [string, string])[]): string[] => pairs.length > 1 ? [] : pairs.map(([prop]) => `${prop}: auto${important}`);
            const ltr = placed("left", "right"), rtl = placed("right", "left");
            if (!rightToLeft) {
                mirror.rtl.push(...cleared(ltr), ...rtl.map(([prop, value]) => `${prop}: ${value}${important}`));
                mirror.ltr.push(...cleared(rtl), ...ltr.map(([prop, value]) => `${prop}: ${value}${important}`));
            }
            node.replaceWith((rightToLeft ? rtl : ltr).map(([prop, value]) => node.clone({ prop, value })));
        });
        for (const [back, declarations] of [[true, mirror.ltr], [false, mirror.rtl]] as const) {
            if (declarations.length > 0) rule.after(`\n${selectors.map(selector => mirrored(selector, back)).join(", ")} { ${declarations.join("; ")} }`);
        }
    }

    /** A `::before` or `::after` that takes up room is a flex item too, though no selector reaches it as a child. */
    #pseudoElements(root: Root): void {
        const placed = new Set<string>();
        root.walkRules(rule => {
            if (/^(absolute|fixed)$/.test(valueOf(rule, "position") ?? "")) for (const selector of rule.selectors) placed.add(selector);
            const gap = valueOf(rule, "grid-column-gap") ?? split(valueOf(rule, "grid-gap") ?? "", "space").at(-1);
            if (gap !== undefined) this.#spaced(rule, rule.selectors.filter(each => !each.includes("::")).flatMap(each => [`${each}::before`, `${each}::after`]), [`--tz-pg: ${length(gap)}`]);
        });
        root.walkRules(rule => {
            if ((valueOf(rule, "content") ?? "none") === "none") return;
            for (const [pseudo, side] of [["before", "end"], ["after", "start"]] as const) {
                this.#spaced(rule, rule.selectors.filter(each => pseudoElement(each) === pseudo && !placed.has(each)), [`-webkit-margin-${side}: calc(var(--tz-me, 0px) + var(--tz-pg, 0px)) !important`]);
            }
        });
    }

    /** The margins that stand in for flex gaps, with each rule's own `@media` around it. */
    spacing(): string {
        if (this.gapped.size === 0) return "";
        const rules = this.#children.map(({ source, css }) => {
            let wrapped = css;
            for (let parent = source.parent; parent?.type === "atrule"; parent = parent.parent) {
                const { name, params } = parent as AtRule;
                wrapped = `@${name} ${params} { ${wrapped} }`;
            }
            return wrapped;
        });
        return `\n@supports ${NO_FLEX_GAP} {\n${PLACES}\n${[...this.gapped].map(childOf).join(",\n")} { ${SPACED} }\n${rules.join("\n")}\n}\n`;
    }
}

const childOf = (selector: string): string => `${selector} > *`;
const inKeyframes = (rule: Rule): boolean => rule.parent?.type === "atrule" && /keyframes$/.test((rule.parent as AtRule).name);

function valueOf(rule: Rule, prop: string): string | undefined {
    let value: string | undefined;
    rule.each(node => { if (node.type === "decl" && node.prop === prop) value = node.value; });
    return value;
}

function lowerDeclaration(node: Declaration): void {
    const width = node.prop === "width" ? /^clamp\((\d+px), (\d+)cqw, (\d+px)\)$/.exec(node.value) : null;
    if (width !== null) {
        node.replaceWith(node.clone({ value: `${width[2]}%` }), node.clone({ prop: "min-width", value: width[1] ?? "" }), node.clone({ prop: "max-width", value: width[3] ?? "" }));
        return;
    }
    const value = lowerValue(node), pair = PAIRS[node.prop], renamed = RENAMED[node.prop];
    if (node.prop === "clip-path") node.cloneBefore({ prop: "-webkit-clip-path", value });
    if (node.prop === "overflow" && value === "clip") node.cloneBefore({ value: "hidden" });
    else if (node.prop === "overflow-wrap" && value === "anywhere") node.cloneBefore({ prop: "word-break", value: "break-word" });
    else if (node.prop === "display" && value === "contents") node.cloneBefore({ value: "inline" });
    else if (node.prop === "scale") node.assign({ prop: "transform", value: `scale(${split(value, "space").join(", ")})` });
    else if (node.prop === "translate") node.assign({ prop: "transform", value: `translate(${split(value, "space").join(", ")})` });
    else if (pair !== undefined) {
        const [start = "", end = start] = split(value, "space");
        node.replaceWith(node.clone({ prop: pair[0], value: start }), node.clone({ prop: pair[1], value: end }));
    } else if (renamed !== undefined) node.replaceWith(renamed.map(prop => node.clone({ prop, value })));
    else if (value !== node.value) node.value = value;
}

/** The ES5 script that runs beside the lowered stylesheet. */
function pageScript(lowering: Lowering): string {
    const { has, inside } = lowering.page;
    const queried = [...has.flatMap(([where, query]) => [where, query]), ...inside.flat()].join(" ");
    const attributes = [...new Set(["class", "dir", "hidden", ...[...queried.matchAll(/\[([\w-]+)/g)].map(match => match[1] ?? "")])];
    return `(function () {
"use strict";
var HAS = ${JSON.stringify(has)};
var INSIDE = ${JSON.stringify(inside)};
var GAPPED = ${JSON.stringify([...lowering.gapped].join(","))};
var PUSHED = ${JSON.stringify([...lowering.pushed].join(","))};
var SQUARE = ${JSON.stringify([...lowering.squares].join(","))};
var FOCUSED = HAS.filter(function (rule) { return rule[1].indexOf(":focus") >= 0 || rule[1].indexOf(".tz-focus-within") >= 0; });
var WAIT = 50, last = -WAIT, waiting = false;
// Where PUSHED is looked at again: everything under \`wide\` places, and the own children of \`near\` ones.
var wide = [document], near = [];
function add(list, place) { if (place && list.indexOf(place) < 0) list.push(place); }
function all(root, selector, run) { for (var i = 0, list = selector ? root.querySelectorAll(selector) : []; i < list.length; i++) run(list[i]); }
function mark(element, name, on) {
    if (element.classList.contains(name) === on) return false;
    element.classList[on ? "add" : "remove"](name);
    return true;
}
// A mark the stylesheet reads like any class, so what is beside and under the element may have changed with it.
function tell(element, name, on) {
    if (!mark(element, name, on)) return;
    add(wide, element.parentNode);
    beside(element);
}
function holds(element, query) {
    if (query.charAt(0) !== "+") return element.querySelector(query) !== null;
    return element.nextElementSibling !== null && element.nextElementSibling.matches(query.slice(1));
}
function ask(rules) { rules.forEach(function (rule) { all(document, rule[0], function (element) { tell(element, rule[2], holds(element, rule[1])); }); }); }
function sync() {
    waiting = false;
    last = Date.now();
    // Focus can move before the observer has been told what was rendered; the last line here drops only this function's own changes.
    read(observer.takeRecords());
    focusWithin();
    ask(HAS);
    INSIDE.forEach(function (rule) {
        function fits(element) { tell(element, rule[3], element.matches(rule[1]) && !(rule[2] && element.matches(rule[2]))); }
        all(document, "." + rule[3], fits);
        if (!rule[0] || document.querySelector(rule[0])) all(document, rule[1], fits);
    });
    if (wide.length > 20) wide = [document];
    wide.forEach(function (place) { push(place, false); });
    near.forEach(function (place) { push(place, true); });
    wide = [];
    near = [];
    // Measured together and written together, so the page is laid out once.
    var squares = [];
    all(document, SQUARE, function (element) { squares.push([element, element.offsetWidth]); });
    squares.forEach(function (square) {
        var width = square[1] + "px";
        if (square[1] > 0 && square[0].style.height !== width) square[0].style.height = width;
    });
    observer.takeRecords();
}
function push(place, own) {
    var pushing = [];
    function each(selector, run) { all(place, selector, function (element) { if (!own || element.parentNode === place) run(element); }); }
    each(PUSHED, function (element) {
        var before = element.previousElementSibling, style = before && element.parentNode.matches(GAPPED || ":not(*)") && getComputedStyle(element);
        if (!style || style.display === "none") return;
        // Only an \`auto\` margin along the line takes the gap's place.
        if (!/auto/.test(style.getPropertyValue(style.getPropertyValue("--tz-r").trim() === "0" ? "--tz-at" : "--tz-as"))) return;
        while (before && getComputedStyle(before).display === "none") before = before.previousElementSibling;
        if (before) pushing.push(before);
    });
    each(".tz-ba", function (element) { if (pushing.indexOf(element) < 0) mark(element, "tz-ba", false); });
    pushing.forEach(function (element) { mark(element, "tz-ba", true); });
}
// At once for a lone change, so code that measures next sees it; in a burst once a frame, which is still before it shows.
function soon() {
    var passed = Date.now() - last;
    if (waiting) return;
    if (passed < 0 || passed >= WAIT) return sync();
    waiting = true;
    requestAnimationFrame(sync);
}
function isText(node) {
    while (node && node.nodeType === 3 && !/\\S/.test(node.data)) node = node.nextSibling;
    return !!node && node.nodeType === 3;
}
// Text beside elements is a flex item too: marks the elements it touches, so they leave the gap it cannot.
function beside(parent) {
    if (!parent || !parent.firstElementChild) return;
    var gapped, afterText = false;
    for (var node = parent.firstChild; node; node = node.nextSibling) {
        if (node.nodeType === 3) afterText = afterText || /\\S/.test(node.data);
        if (node.nodeType !== 1) continue;
        var beforeText = isText(node.nextSibling);
        if ((afterText || beforeText) && gapped === undefined) gapped = parent.matches(GAPPED || ":not(*)");
        mark(node, "tz-at", afterText && gapped);
        mark(node, "tz-bt", beforeText && gapped);
        afterText = false;
    }
}
function read(records) {
    records.forEach(function (record) {
        // Children coming or going, like \`hidden\`, can show or hide the element itself, which its siblings' gaps depend on.
        if (record.type === "childList") add(wide, record.target);
        add(record.type === "childList" || record.attributeName === "hidden" ? near : wide, record.target.parentNode);
        beside(record.target);
        if (record.type !== "childList") beside(record.target.parentNode);
        for (var i = 0; i < record.addedNodes.length; i++) {
            if (record.addedNodes[i].nodeType !== 1) continue;
            beside(record.addedNodes[i]);
            all(record.addedNodes[i], "*", beside);
        }
    });
}
var observer = new MutationObserver(function (records) { read(records); soon(); });
observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ${JSON.stringify(attributes)} });
// A focus move by itself changes only what asks about focus. With it may come things just rendered, which need the rest.
var ancestors = [];
function focusWithin() {
    var next = [];
    for (var node = document.activeElement; node; node = node.parentElement) next.push(node);
    ancestors.forEach(function (element) { if (next.indexOf(element) < 0) mark(element, "tz-focus-within", false); });
    next.forEach(function (element) { mark(element, "tz-focus-within", true); });
    ancestors = next;
}
function moved() {
    read(observer.takeRecords());
    focusWithin();
    ask(FOCUSED);
    observer.takeRecords();
    if (wide.length || near.length) soon();
}
document.addEventListener("focusin", moved);
document.addEventListener("focusout", function () { setTimeout(moved, 0); });
all(document, "*", beside);
sync();
})();
`;
}

export function lowerCssSource(source: string): { readonly css: string; readonly domScript: string } {
    const root = postcss.parse(source), lowering = new Lowering(root);
    const grids = lowering.grids.length === 0 ? "" : `\n@supports not (display: grid) {\n${lowering.grids.join("\n")}\n}\n`;
    return { css: `* { ${OWN_DEFAULTS} }\n:root, [dir="ltr"] { ${DIRECTIONS.ltr} }\n[dir="rtl"] { ${DIRECTIONS.rtl} }\n${String(root)}${lowering.spacing()}${grids}`, domScript: pageScript(lowering) };
}

/** Rewrites `cssFile` in place and writes the script it needs to `scriptFile`. */
export function lowerCss(cssFile: string, scriptFile: string): void {
    const { css, domScript } = lowerCssSource(readFileSync(cssFile, "utf8"));
    writeFileSync(cssFile, css);
    writeFileSync(scriptFile, domScript);
}
