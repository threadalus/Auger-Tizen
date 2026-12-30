import assert from "node:assert/strict";
import { test } from "node:test";
import { liveTV } from "../../src/api/liveTVOperations.ts";
import type { OnScreenLogo } from "../../src/contracts/v2/liveTV.ts";
import type { TimelineMarker } from "../../src/contracts/v2/markers.ts";
import { logoBox, logoIsUp, logoShift } from "../../src/player/channelLogo.ts";
import { fixture } from "./support/fakeSilo.ts";

// Expected values follow "On-screen logo" in the TV API document of silo-server and silo-apple LiveTVOnScreenLogoTests at b54178b4.
const logo: OnScreenLogo = {
    corner: "bottom_right", anchor: "picture", style: "color",
    widthPercent: 10, marginXPercent: 4, marginYPercent: 2, opacityPercent: 60,
    everySeconds: 600, showSeconds: 20, avoidCredits: true, showOnTune: true,
};
const marker = (startSeconds: number, endSeconds: number, kind: TimelineMarker["kind"] = "credits"): TimelineMarker => ({ kind, startSeconds, endSeconds });

/** The seconds at which the logo comes up and goes. */
function edges(value: OnScreenLogo, length: number, quiet: readonly TimelineMarker[] = []): number[] {
    const found: number[] = [];
    let up = false;
    for (let second = 0; second < length; second++) {
        if (logoIsUp(value, second, quiet) === up) continue;
        up = !up;
        found.push(second);
    }
    return found;
}

test("the channel logo comes up once a period by the position in the file", () => {
    assert.deepEqual(edges(logo, 1300), [0, 20, 600, 620, 1200, 1220]);
    assert.deepEqual(edges({ ...logo, everySeconds: 0 }, 200, [marker(50, 60)]), [0, 50, 60]);
    assert.equal(logoIsUp(logo, NaN, []), false);
    assert.equal(logoIsUp(logo, -1, []), false);
});

test("a showing due inside a marker waits for its end within the period", () => {
    // One marker runs into the next, and the Server may list them in any order.
    assert.deepEqual(edges(logo, 700, [marker(45, 90, "recap"), marker(0, 45, "intro")]), [90, 110, 600, 620]);
    // The period due at 1200 has no room. 1900 is in the one due at 1800.
    assert.deepEqual(edges(logo, 2000, [marker(610, 1900)]), [0, 20, 600, 610, 1900, 1920]);
    // A short marker takes its time from the showing.
    assert.deepEqual(edges(logo, 100, [marker(5, 10, "preview")]), [0, 5, 10, 20]);
});

test("the channel logo stands in the fitted picture or on the whole screen", () => {
    // A 4:3 picture is 1440 wide between two bars of 240, so one percent is 14.4 px.
    const near = (actual: ReturnType<typeof logoBox>, left: number, top: number, side: number) => {
        assert.ok(actual);
        const round = (values: number[]) => values.map(value => Math.round(value * 1000) / 1000);
        assert.deepEqual(round([actual.left, actual.top, actual.side]), round([left, top, side]));
    };
    near(logoBox(logo, 4 / 3, false), 1680 - 57.6 - 144, 1080 - 28.8 - 144, 144);
    near(logoBox({ ...logo, corner: "bottom_left" }, 4 / 3, false), 240 + 57.6, 1080 - 28.8 - 144, 144);
    near(logoBox({ ...logo, corner: "top_right" }, 4 / 3, false), 1680 - 57.6 - 144, 28.8, 144);
    // 2.4:1 is 800 high between two bars of 140.
    near(logoBox({ ...logo, corner: "top_left" }, 2.4, false), 76.8, 140 + 38.4, 192);
    const screen = [1920 - 76.8 - 192, 1080 - 38.4 - 192, 192] as const;
    near(logoBox(logo, 4 / 3, true), ...screen);
    near(logoBox({ ...logo, anchor: "screen" }, undefined, false), ...screen);
    assert.equal(logoBox(logo, undefined, false), undefined, "it waits for the picture's shape");
});

test("the channel logo moves every three minutes by the clock", () => {
    const steps = Array.from({ length: 9 }, (_, i) => logoShift(i * 180000).join());
    assert.equal(new Set(steps).size, 9);
    assert.equal(logoShift(179999).join(), steps[0]);
    assert.equal(logoShift(9 * 180000).join(), steps[0]);
});

const wire = {
    enabled: true, corner: "top_left", anchor: "picture", style: "white", width_percent: 9, margin_x_percent: 4, margin_y_percent: 5,
    opacity_percent: 60, every_seconds: 900, show_seconds: 20, avoid_credits: true, show_on_tune: false,
};
function decode(fields: Record<string, unknown>) {
    const page = fixture("tv_channels_list");
    const [first] = page.items as Record<string, unknown>[];
    const channel = liveTV.channelList().decode({ ...page, items: [{ ...first, ...fields }] }).items[0]!;
    assert.equal(channel.id, first!.id);
    return channel;
}

test("a channel carries its on-screen logo", () => {
    const channel = decode({ on_screen_logo: wire, on_screen_logo_url: "/art/logo.png" });
    assert.deepEqual(channel.onScreenLogo, {
        corner: "top_left", anchor: "picture", style: "white", widthPercent: 9, marginXPercent: 4, marginYPercent: 5,
        opacityPercent: 60, everySeconds: 900, showSeconds: 20, avoidCredits: true, showOnTune: false,
    });
    assert.equal(channel.onScreenLogoUrl, "/art/logo.png");
    for (const corner of ["top_left", "top_right", "bottom_left", "bottom_right"]) {
        assert.equal(decode({ on_screen_logo: { ...wire, corner } }).onScreenLogo?.corner, corner);
    }
});

test("a missing, unknown or malformed on-screen logo leaves out the logo and keeps the channel", () => {
    const none = decode({});
    assert.equal(none.onScreenLogo, undefined);
    assert.equal(none.onScreenLogoUrl, undefined);
    for (const change of [{ corner: "center" }, { anchor: "bars" }, { style: "outline" }, { width_percent: "9" }, { width_percent: 0 }, { every_seconds: -1 }, { avoid_credits: undefined }]) {
        assert.equal(decode({ on_screen_logo: { ...wire, ...change } }).onScreenLogo, undefined, JSON.stringify(change));
    }
    for (const value of [null, "logo", []]) assert.equal(decode({ on_screen_logo: value }).onScreenLogo, undefined);
    assert.equal(decode({ on_screen_logo: wire, on_screen_logo_url: 7 }).onScreenLogoUrl, undefined);
});
