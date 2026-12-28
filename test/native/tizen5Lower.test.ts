import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parse } from "acorn";
import { expandIs, lowerCss, lowerCssSource } from "../../scripts/lower-css.ts";
import { lowerFontSource } from "../../scripts/lower-font.ts";
import { lowerRegex, lowerRegexSource } from "../../scripts/lower-regex.ts";

const css = (source: string): string => lowerCssSource(source).css.replace(/\s+/g, " ").trim();
/** The sheet without the opening defaults, the closing block of margins or the `--tz-*` notes those margins read. */
const body = (source: string): string => css(source).replace(/^\* \{[^}]*\} :root[^}]*\} \[dir="rtl"\] \{[^}]*\} /, "").replace(/ @supports not .*$/, "").replace(/ --tz-[a-z]+: [^;}]*;?/g, "");

test("Unicode property regexes become plain ranges that match the same text", () => {
    const { code, count } = lowerRegexSource(String.raw`var out = ["Ünï 42".match(/\p{L}+/gu), "a-ß!".split(/[^\p{L}\p{N}]+/u), "e\u0301x".replace(new RegExp("\\p{M}", "gu"), ""), "abc".replace(/b/g, "x"), /\P{L}/u.test("\u{1F600}"), "\u{10400}".match(/^\p{L}$/u) !== null];`);
    assert.equal(count, 5);
    assert.doesNotMatch(code, /\\[pP]\{/);
    parse(code, { ecmaVersion: 2017, sourceType: "script" });
    const page: { out?: unknown } = {};
    runInNewContext(code, page);
    assert.deepEqual(JSON.parse(JSON.stringify(page.out)), [["Ünï"], ["a", "ß", ""], "ex", "axc", true, true]);
});

test("a file without property escapes is left byte for byte, and one with them is rewritten in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "auger-lower-"));
    try {
        const file = join(dir, "main.js"), plain = "var a = /[a-z]+/u, b = '\\\\p{L}';\n";
        writeFileSync(file, plain);
        assert.equal(lowerRegex(file), 0);
        assert.equal(readFileSync(file, "utf8"), plain);
        writeFileSync(file, "var a = /\\p{Lu}/u;");
        assert.equal(lowerRegex(file), 1);
        assert.doesNotMatch(readFileSync(file, "utf8"), /\\p/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a property escape built from a variable stops the build instead of failing on the TV", () => {
    assert.throws(() => lowerRegexSource("var a = new RegExp('\\\\p{L}' + tail, 'u');"), /property escape/);
});

test(":is() and :where() become one selector per choice, keeping each rule's weight", () => {
    assert.deepEqual(expandIs(".a:is(.b, .c) .d"), [".a.b .d", ".a.c .d"]);
    assert.deepEqual(expandIs(":is(.a .b, .c) .d:focus"), [".a .b .d:focus", ".c:not(.tz-) .d:focus"], "the lighter choice is weighted up to the heavier one");
    assert.deepEqual(expandIs(".a :is(button, .b)"), [".a button:not(.tz-)", ".a .b"]);
    assert.deepEqual(expandIs(".x:is(button):focus"), ["button.x:focus"], "a tag name goes first");
    assert.deepEqual(expandIs(":where(*)"), ["*"]);
    assert.deepEqual(expandIs(".a:is(.b, .c):is(.d, .e)"), [".a.b.d", ".a.b.e", ".a.c.d", ".a.c.e"]);
});

test("a :not() list or :has() the engine cannot read becomes a class of the same weight that the page keeps in step", () => {
    assert.equal(body(".a > :not(.b, .c) { color: red } .a:not(.b) { top: 0 }"), ".a > :not(.tz-in-0) { color: red } .a:not(.b) { top: 0 }", "split in two it would outweigh rules it lost to");
    const has = lowerCssSource(".row:has(.on) .x { color: red } .row:has(.on) { top: 0 } .p:has(> :is(.q, .r)) { top: 1px } .s:not(:has(.t)) { top: 2px }");
    assert.match(has.css, /\.row\.tz-has-0 \.x/);
    assert.match(has.css, /\.row\.tz-has-0 \{/, "the same question is asked once");
    assert.match(has.css, /\.p\.tz-has-1 \{/);
    assert.match(has.css, /\.s:not\(\.tz-has-2\) \{/);
    assert.doesNotMatch(has.css, /:has\(/);
    assert.ok(has.domScript.includes(JSON.stringify([".row", ":scope .on", "tz-has-0"])));
    assert.ok(has.domScript.includes(JSON.stringify([".p", ":scope > .q, :scope > .r", "tz-has-1"])));
    const inside = lowerCssSource(".x:not(.y svg, .z) { color: red }");
    assert.match(inside.css, /\.x:not\(\.tz-in-0\):not\(tz-\) \{/);
    assert.ok(inside.domScript.includes(JSON.stringify(["", ".y svg, .z", "", "tz-in-0"])));
});

test("a :where() that weighs nothing still weighs nothing: the page marks what it matches", () => {
    const { css: lowered, domScript } = lowerCssSource(":where(:root[dir=rtl]) :is(.a, .b):where(:not([dir=ltr] *)), :where(:root[dir=rtl]) .c .d { color: red }");
    assert.match(lowered, /\n\.tz-in-0, \.tz-in-1\.tz-in-1 \{ color: red \}/);
    assert.ok(domScript.includes(JSON.stringify([":root[dir=rtl]", ":root[dir=rtl] .a, :root[dir=rtl] .b", "[dir=ltr] *", "tz-in-0"])));
    assert.ok(domScript.includes(JSON.stringify([":root[dir=rtl]", ":root[dir=rtl] .c .d", "", "tz-in-1"])));
});

test("logical margins, padding and borders use names Chromium 63 knows, and logical insets are mirrored", () => {
    const margin = css(".a { margin-inline: 3px 5px; margin-block: 1px; }");
    assert.match(margin, /-webkit-margin-start: 3px/);
    assert.match(margin, /-webkit-margin-end: 5px/);
    assert.match(margin, /margin-top: 1px; .*margin-bottom: 1px/);
    assert.equal(body(".a { padding-inline: 4px 8px; padding-block: 2px }"), ".a { -webkit-padding-start: 4px; -webkit-padding-end: 8px; padding-top: 2px; padding-bottom: 2px }");
    assert.equal(body(".a { border-inline-start: 1px solid red }"), ".a { -webkit-border-start: 1px solid red }");
    assert.equal(body(".a { inset-block: 0; top: 1px }"), ".a { top: 0; bottom: 0; top: 1px }");
    assert.equal(body(".a .b::after { inset-inline-start: 12px }"),
        '.a .b::after { left: 12px }'
        + ' [dir="rtl"] .a .b::after, .a[dir="rtl"] .b::after, .a .b[dir="rtl"]::after { left: auto; right: 12px }'
        + ' [dir="rtl"] [dir="ltr"] .a .b::after, [dir="rtl"] .a[dir="ltr"] .b::after, [dir="rtl"] .a .b[dir="ltr"]::after { right: auto; left: 12px }', "the direction can be set above the elements named or on one of them");
    assert.equal(body('.a { left: auto; inset-inline-start: 6px } :root[dir="rtl"] .c { inset-inline-end: 1px }').includes(':root[dir="rtl"] .c { left: 1px }'), true, "a rule already for right to left is written once");
    assert.equal(body(".a { transition: margin-inline-start 1s ease, scale 2s }"), ".a { transition: margin-left 1s ease, margin-right 1s ease, transform 2s }", "a logical margin does not animate there under its own name");
});

test("values and properties Chromium 63 lacks fall back to the closest it has", () => {
    assert.equal(body(".a { scale: .98 }"), ".a { transform: scale(.98) }");
    assert.equal(body(".a { translate: calc(-1 * var(--x)) 0 }"), ".a { transform: translate(calc(-1 * var(--x)), 0) }");
    assert.equal(body(".a { overflow: clip }"), ".a { overflow: hidden; overflow: clip }");
    assert.equal(body(".a { overflow-wrap: anywhere }"), ".a { word-break: break-word; overflow-wrap: anywhere }");
    assert.equal(body(".a { background: radial-gradient(circle 50cqmax at 0 0, red, blue) }"), ".a { background: radial-gradient(ellipse 50% 50% at 0 0, red, blue) }");
    assert.equal(body(".a { display: contents }"), ".a { display: inline; display: contents }");
    assert.equal(body(".a { width: clamp(24px, 4cqw, 40px) }"), ".a { width: 4%; min-width: 24px; max-width: 40px }");
    assert.equal(body(".a { --x: max(0px, (var(--y) - 2px) / 2) }"), ".a { --x: calc((var(--y) - 2px) / 2) }");
    assert.equal(body(".a { display: grid; gap: 1px 2px; }"), ".a { display: grid; grid-gap: 1px 2px; }");
    assert.equal(body(".a { display: grid; row-gap: 1px; column-gap: 2px }"), ".a { display: grid; grid-row-gap: 1px; grid-column-gap: 2px }");
});

test("text asks for Inter's shape for its size through font-stretch, which Chromium before 79 shares between elements", () => {
    const sheet = (value: string): string => css(`:root { --silo-sf-cap-scale: 0.9685 } .a { ${value} }`);
    const stretch = (value: string): string | undefined => /font-stretch: ([^;}]+?) ?[;}]/.exec(sheet(value))?.[1];
    assert.equal(stretch("font-size: 24px"), "105%");
    assert.equal(stretch("font-size: calc(22px * var(--silo-sf-cap-scale))"), "103.75%");
    assert.equal(stretch("font: 500 24px/29px var(--silo-font)"), "105%");
    assert.equal(stretch("font-size: 12px"), "100%", "Inter's smallest shape is for 14px");
    assert.equal(stretch("font-size: 92px"), "109%", "and its largest for 32px");
    for (const inherited of ["font: inherit", "font-size: 0.85em", "font-size: calc(var(--avatar-size) * .45)"]) assert.equal(stretch(inherited), undefined, inherited);
    assert.doesNotMatch(sheet("font-size: 24px"), /font-variation-settings/, "which costs Chromium 63 a font for every element");
});

test("the lowered stylesheet loads the copy of Inter that font-stretch works on", () => {
    assert.equal(body('@font-face { font-family: "Inter"; src: url(../fonts/InterVariable.woff2) format("woff2"); font-weight: 100 900 }'),
        '@font-face { font-family: "Inter"; src: url(../fonts/InterVariable-legacy.woff2) format("woff2"); font-stretch: 100% 109%; font-weight: 100 900 }');
    const mono = '@font-face { font-family: "Roboto Mono"; src: url(../fonts/RobotoMono-Variable.ttf) }';
    assert.equal(body(mono), mono);
});

test("a font without the size axis stops the build", () => {
    const inter = readFileSync(new URL("../../app/fonts/InterVariable.woff2", import.meta.url));
    assert.throws(() => lowerFontSource(lowerFontSource(inter)), /size axis/);
    assert.throws(() => lowerFontSource(readFileSync(new URL("../../app/fonts/RobotoMono-Variable.ttf", import.meta.url))), /WOFF2/);
});

test("legacy CSS uses prefixed placeholders and clip paths, and RGBA for hex alpha borders", () => {
    const style = css(".a::placeholder { border: 1px solid #ff000080; clip-path: inset(2px) }");
    assert.match(style, /::-webkit-input-placeholder/);
    assert.match(style, /-webkit-clip-path: inset\(2px\)/);
    assert.match(style, /border: 1px solid rgba\(255, 0, 0, 0\.50/);
});

test("without Grid, both player layouts keep two columns and the account icon stays inline", () => {
    const [, fallback = ""] = css(`
        .player-info { display: grid; grid-template-columns: 1fr 1fr; gap: 48px }
        .player-stats-column { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 10px 24px }
        .accounts-plus { display: inline-grid; place-items: center }
    `).split("@supports not (display: grid)");
    assert.match(fallback, /\.player-info \{ display: flex;[^}]*--tz-cols: 2; --tz-x: 48px/);
    assert.match(fallback, /\.player-stats-column \{ display: flex;[^}]*--tz-cols: 2; --tz-x: 24px; --tz-y: 10px/);
    assert.match(fallback, /\.accounts-plus \{ display: inline-flex; align-items: center; justify-content: center/);
});

test("a grid outside the supported column layouts stops the build", () => {
    assert.throws(() => lowerCssSource(".a { display: grid; grid-template-columns: 1fr 2fr 1fr }"), /grid-template-columns/);
    assert.throws(() => lowerCssSource(".a { display: grid; grid-template-rows: auto 1fr }"), /grid-template-rows/);
});

test("the legacy parser checks static regex constructors as well as literals", () => {
    for (const input of ['new RegExp("(?<=a)b")', "/(?<!a)b/", 'RegExp(".", "s")', 'new RegExp("(?<label>a)")']) {
        assert.throws(() => lowerRegexSource(input), SyntaxError, input);
    }
    const text = 'var example = "(?<=a)b";';
    assert.equal(lowerRegexSource(text).code, text);
});

test("a value nobody has taught the build to lower stops it", () => {
    assert.throws(() => lowerCssSource(".a { width: min(1px, 2vw) }"), /min\(/);
    assert.throws(() => lowerCssSource(".a { height: 10dvh }"), /dvh/);
});

test("a flex gap becomes margins on engines without it, and keeps its own name on the ones with it", () => {
    const { css: lowered } = lowerCssSource(".a { display: flex; gap: 8px 16px } @media (max-width: 9px) { .b .a { flex-direction: column } }");
    const [sheet = "", margins = ""] = lowered.split("@supports not (appearance: none)");
    assert.match(sheet, /\.a \{ display: flex; grid-gap: 8px 16px \}/);
    assert.match(margins, /\.a > \* \{ --tz-f: 1; --tz-gx: 16px; --tz-gy: 8px \}/);
    assert.match(margins, /@media \(max-width: 9px\) \{ \.b \.a > \* \{ --tz-r: 0 \} \}/);
});

test("a margin that differs by direction follows the element's own direction without outranking other rules", () => {
    const sheet = css(".a { margin: 1px 2px 3px 4px } .b { margin-left: auto } .c { direction: ltr }");
    assert.match(sheet, /\.a \{[^}]*--tz-ms: calc\(var\(--tz-ltr\) \* 4px \+ \(1 - var\(--tz-ltr\)\) \* 2px\)/);
    assert.match(sheet, /\.b \{[^}]*--tz-as: var\(--tz-ltr-auto\)/);
    assert.match(sheet, /\.c \{ direction: ltr;[^}]*--tz-ltr: 1 ?\}/);
    assert.doesNotMatch(sheet, /\[dir="rtl"\] \.[abc]/);
});

test("a drawn ::before that takes up room keeps its own margin and gets the gap too", () => {
    const { css: lowered } = lowerCssSource(".a { display: flex; gap: 7px } .a::before { content: '-'; margin-inline-end: -7px } .b { display: flex; gap: 5px } .b::before { content: ''; position: absolute } .a-chosen::after { content: '+' }");
    assert.match(lowered, /\.a::before \{[^}]*--tz-me: -7px/);
    assert.match(lowered, /\.a::before, \.a::after \{ --tz-pg: 7px \}/);
    assert.match(lowered, /\.a::before \{ -webkit-margin-end: calc\(var\(--tz-me, 0px\) \+ var\(--tz-pg, 0px\)\) !important \}/);
    assert.match(lowered, /\.a-chosen::after \{ -webkit-margin-start: calc\(var\(--tz-me, 0px\) \+ var\(--tz-pg, 0px\)\) !important \}/, "one drawn by another class of the row gets the row's gap");
    assert.doesNotMatch(lowered, /\.b::before \{ -webkit/, "one taken out of the row gets none");
});

test("what is in a scrolling column keeps its height, which Chromium before 72 takes from a flex box", () => {
    assert.match(css(".a { display: flex; flex-direction: column; overflow-y: auto }"), /\.a > \* \{ flex-shrink: 0 \}/);
    assert.match(css(".a { display: flex; flex-direction: column; overflow: hidden auto }"), /\.a > \* \{ flex-shrink: 0 \}/);
    assert.doesNotMatch(css(".a { display: flex; flex-direction: column; overflow: hidden } .b { display: flex; overflow-x: auto }"), /flex-shrink/);
});

test("a focused caption moves down only where the enlarged artwork would reach it", () => {
    const sheet = css(".a { --card-caption-gap: 16px } .b { --card-art-height: calc(390px * var(--s)); --card-caption-gap: 16px } .a .c { transform: translateY(max(0px, calc(17px - var(--card-caption-gap)))) }");
    assert.match(sheet, /\.a \{ --card-caption-gap: 16px ?; --tz-cap: 0 ?\}/, "1.05 times a row's 312px artwork stays clear of it");
    assert.match(sheet, /\.b \{[^}]*--card-caption-gap: 16px ?; --tz-cap: 1 ?\}/);
    assert.match(sheet, /translateY\(calc\(var\(--tz-cap\) \* calc\(17px - var\(--card-caption-gap\)\)\)\)/);
});

test("the stylesheet and its script are written where the package expects them, and the script is ES5", () => {
    const dir = mkdtempSync(join(tmpdir(), "auger-lower-"));
    try {
        const file = join(dir, "main.css"), script = join(dir, "dom.js");
        writeFileSync(file, ".a { display: flex; gap: 12px } .b:has(.c) { color: red } .d { aspect-ratio: 1 / 1 }");
        lowerCss(file, script);
        assert.match(readFileSync(file, "utf8"), /\.b\.tz-has-0/);
        parse(readFileSync(script, "utf8"), { ecmaVersion: 5, sourceType: "script" });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
