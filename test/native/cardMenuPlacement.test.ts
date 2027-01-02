import assert from "node:assert/strict";
import { test } from "node:test";
import { POPOVER_ANCHOR_GAP, POPOVER_SCREEN_INSET, POPOVER_WIDTH, popoverPlacement } from "../../src/ui/actionPopover.ts";

const viewport = { width: 1920, height: 1080 };

test("TVActionMenuPlacement sits 16 px right of its anchor and aligns with its top", () => {
    const anchor = { left: 80, top: 673, width: 360, height: 200 };
    assert.deepEqual(
        popoverPlacement(anchor, 300, viewport),
        { left: 80 + 360 + POPOVER_ANCHOR_GAP, top: 673, maxHeight: 1080 - POPOVER_SCREEN_INSET * 2, opensLeft: false },
    );
});

test("TVActionMenuPlacement flips left near the trailing edge and clamps vertically to the 48 px screen inset", () => {
    const right = { left: 1500, top: 900, width: 360, height: 200 };
    assert.deepEqual(
        popoverPlacement(right, 406, viewport),
        {
            left: 1500 - POPOVER_ANCHOR_GAP - POPOVER_WIDTH,
            top: 1080 - POPOVER_SCREEN_INSET - 406,
            maxHeight: 1080 - POPOVER_SCREEN_INSET * 2,
            opensLeft: true,
        },
    );
    const high = { left: 120, top: 10, width: 220, height: 330 };
    assert.equal(popoverPlacement(high, 250, viewport).top, POPOVER_SCREEN_INSET, "clamps to top safe inset");
});

test("TVActionMenuPlacement falls back inside the screen inset when neither side fits", () => {
    const wide = { left: 400, top: 200, width: 1120, height: 200 };
    assert.deepEqual(
        popoverPlacement(wide, 250, viewport),
        {
            left: 1920 - POPOVER_SCREEN_INSET - POPOVER_WIDTH,
            top: 200,
            maxHeight: 1080 - POPOVER_SCREEN_INSET * 2,
            opensLeft: false,
        },
    );
});
