import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAppearance, decodeCues, DEFAULT_APPEARANCE } from "../../src/contracts/v2/subtitles.ts";
import { playbackContext } from "../../src/player/capabilities.ts";
import { isLowLegibilitySubtitleAppearance } from "../../src/player/subtitleAppearance.ts";

test("subtitle preferences merge sparse profile values and reject unsafe or invalid styles", () => {
    const body = (value: unknown) => ({ profile_id: "p1", effective_value: JSON.stringify(value) });
    assert.deepEqual(decodeAppearance(body({ fontSize: "xxlarge", position: "top", textOpacity: 20 }), "p1"), { ...DEFAULT_APPEARANCE, fontSize: "xxlarge", position: "top", textOpacity: 20 });
    for (const value of [{ fontFamily: "url(evil)" }, { fontColor: "red" }, { backgroundOpacity: 101 }, { textOpacity: 0 }, { position: "middle" }, { textOutline: "false" }]) assert.throws(() => decodeAppearance(body(value), "p1"));
    assert.throws(() => decodeAppearance(body({ fontSize: "large" }), "p2"));
});

test("text subtitles retain source timing, overlap and safe plain text without executable markup", () => {
    const embedded = [
        "\uFEFFWEBVTT",
        "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0",
        "",
        "NOTE an arrow --> is not a cue",
        "",
        "21",
        "00:14:16.400 --> 00:14:19.800 line:90% align:middle",
        "<b>Good morning.</b>",
        "<00:14:17.200>from the east",
        "",
    ].join("\n");
    assert.deepEqual(decodeCues(embedded, "vtt", 0), [{ start: 856.4, end: 859.8, text: "Good morning.\nfrom the east", placement: { alignment: 2, position: { x: 0.5, y: 0.9 } } }]);
    const cues = decodeCues("WEBVTT\n\n00:01.000 --> 00:03.000\n<b>Hello</b> &amp; welcome\n\n00:02.000 --> 00:04.000\nSecond line\n\n00:05.000 --> 00:04.000\nInvalid", "vtt", 10);
    assert.deepEqual(cues, [{ start: 11, end: 13, text: "Hello & welcome" }, { start: 12, end: 14, text: "Second line" }]);
    assert.deepEqual(decodeCues("[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,{\\b1}Hello\\Nthere, friend", "ass", 0), [{ start: 1, end: 2, text: "Hello\nthere, friend" }]);
    assert.throws(() => decodeCues("text", "sup", 0));
    const caps = playbackContext("S95C", "0.1").deliveries.original_http;
    assert.equal(caps?.subtitles.sidecar_text, true);
    assert.equal(caps?.subtitles.embedded_bitmap, false);
    assert.equal(caps?.subtitles.ass_styling, false);
});

test("WebVTT percentages name a point, numbered lines choose a side and SRT keeps the Profile position", () => {
    const decode = (settings: string, format = "webvtt") => decodeCues("00:01.000 --> 00:03.000 " + settings + "\n<b>Sign</b>", format, 10);
    const cue = { start: 11, end: 13, text: "Sign" };
    for (const [settings, placement] of [
        ["line:10%", { alignment: 8, position: { x: 0.5, y: 0.1 } }],
        ["line:50%", { alignment: 2, position: { x: 0.5, y: 0.5 } }],
        ["line:12.5%,center\tposition:80%,line-right align:end size:40%", { alignment: 6, position: { x: 0.8, y: 0.125 } }],
        ["line:90%,start align:left", { alignment: 7, position: { x: 0, y: 0.9 } }],
        ["line:-30%,end position:200% align:right", { alignment: 3, position: { x: 1, y: 0 } }],
        ["line:0 align:start", { alignment: 7 }], ["line:3", { alignment: 8 }], ["line:-1", { alignment: 2 }],
        ["position:20% align:end", { alignment: 3 }], ["align:middle", { alignment: 2 }],
    ] as const) assert.deepEqual(decode(settings), [{ ...cue, placement }], settings);
    for (const settings of ["size:50%", "vertical:rl line:10%", "line:NaN% align:start", "line:10% position:%", "position:Infinity%",
        "line:10px", "line:0x10%", "line:10%:bad", "line:10% position:20%:bad", "line:" + "9".repeat(5000), "line:" + "9".repeat(5000) + "%"]) {
        assert.deepEqual(decode(settings), [cue], settings.slice(0, 40));
    }
    assert.deepEqual(decode("line:10% align:start", "srt"), [cue]);
});

test("ASS and SSA use inline overrides and script coordinates, never a style's alignment or a drawing", () => {
    const header = "\uFEFF[Script Info]\r\nPlayResX: 1280\r\nPlayResY: 720\r\n[V4+ Styles]\r\nFormat: Name, Alignment\r\nStyle: Sign,9\r\n";
    const decode = (tags: string, script = header, format = "ass") => decodeCues(script +
        "[Events]\nFormat: Start, End, Style, Text\nDialogue: 0:00:01.00,0:00:02.00,Sign,{" + tags + "}Exit\\Nnow, please", format, 5);
    const cue = { start: 6, end: 7, text: "Exit\nnow, please" };
    assert.deepEqual(decode("\\pos(320, 360)"), [{ ...cue, placement: { alignment: 2, position: { x: 0.25, y: 0.5 } } }]);
    assert.deepEqual(decode("\\an7\\b1}{\\pos(640,90)", header, "ssa"), [{ ...cue, placement: { alignment: 7, position: { x: 0.5, y: 0.125 } } }]);
    assert.deepEqual(decode("\\an9"), [{ ...cue, placement: { alignment: 9 } }]);
    assert.deepEqual(decode("\\pos(192,72)", ""), [{ ...cue, placement: { alignment: 2, position: { x: 0.5, y: 0.25 } } }]);
    assert.deepEqual(decode("\\pos(192,72)", "[Script Info]\nPlayResX: NaN\nPlayResY: 720\n"), decode("\\pos(192,72)", ""));
    assert.deepEqual(decode("\\pos(-12,900)"), [{ ...cue, placement: { alignment: 2, position: { x: 0, y: 1 } } }]);
    for (const tags of ["\\b1", "\\a6", "\\an10", "\\move(1,2,3,4)", "\\pos(,0)", "\\pos(1,2,3)", "\\pos(1,2",
        "\\pos(NaN,50)\\an8", "\\pos(1,Infinity)", "\\pos(0x10,0)", "\\pos(1," + "9".repeat(5000) + ")"]) {
        assert.deepEqual(decode(tags), [cue], tags.slice(0, 40));
    }
    assert.deepEqual(decode("\\an7\\pos(1,2)\\p1"), []);
    // Twenty times slower than a linear check would be, and far under the minutes a backtracking one takes.
    const started = performance.now();
    assert.deepEqual(decode("\\pos(" + "1".repeat(200_000) + "x,0)"), [cue]);
    assert.ok(performance.now() - started < 1000, "a long run of digits is read once");
    for (const tag of ["\\p 1", "\\p+1", "\\p01", "\\p 01"]) assert.deepEqual(decode(tag), [], tag);
    assert.deepEqual(decode("\\p0"), [cue]);
});

test("isLowLegibilitySubtitleAppearance matches tvOS contrast and opacity gates", () => {
    assert.equal(isLowLegibilitySubtitleAppearance(DEFAULT_APPEARANCE), false);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, textOpacity: 25 }), true);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, textOpacity: 30 }), false);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, fontColor: "#000000", backgroundStyle: "none" }), true);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, fontColor: "#000000", backgroundStyle: "shadow" }), true);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, fontColor: "#000000", backgroundStyle: "box", backgroundOpacity: 0 }), true);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, fontColor: "#000000", backgroundStyle: "box", backgroundOpacity: 25 }), false);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, fontColor: "#000000", backgroundStyle: "none", textOutline: true }), false);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, fontColor: "#000000", backgroundStyle: "outline" }), false);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, fontColor: "#3f3f3f", backgroundStyle: "none" }), true);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, fontColor: "#404040", backgroundStyle: "none" }), false);
    assert.equal(isLowLegibilitySubtitleAppearance({ ...DEFAULT_APPEARANCE, fontColor: "invalid", backgroundStyle: "none" }), false);
});
