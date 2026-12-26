import assert from "node:assert/strict";
import { test } from "node:test";
import { bufferingQualityModes, bufferingQualityTitle, bitrateLabel } from "../../src/ui/qualitySettings.ts";

test("bitrate labels match Apple's Maximum Bitrate picker", () => {
    assert.equal(bitrateLabel(null), "No limit");
    assert.equal(bitrateLabel(0), "No limit");
    assert.equal(bitrateLabel(999), "999 kbps");
    assert.equal(bitrateLabel(1000), "1 Mbps");
    assert.equal(bitrateLabel(1500), "1.5 Mbps");
    assert.equal(bitrateLabel(1999), "2.0 Mbps");
    assert.equal(bitrateLabel(6000), "6 Mbps");
    assert.equal(bitrateLabel(200000), "200 Mbps");
});

test("buffering rows use the settings manifest's title and option labels", () => {
    assert.equal(bufferingQualityTitle(), "Lower quality when buffering");
    assert.deepEqual(bufferingQualityModes(), [["never", "Never"], ["ask", "Ask first"], ["always", "Automatically"]]);
});
