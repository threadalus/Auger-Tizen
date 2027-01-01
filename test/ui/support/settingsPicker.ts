import assert from "node:assert/strict";
import type { Tv } from "./tv.ts";

export async function assertPickerFits(tv: Tv, count: number): Promise<void> {
    const dialog = tv.page.getByRole("dialog");
    const list = dialog.locator(".settings-modal-options");
    assert.equal(await list.locator("button").count(), count);
    const layout = await list.evaluate(node => ({
        overflow: node.scrollHeight - node.clientHeight,
        bottom: Math.round(node.parentElement!.getBoundingClientRect().bottom - node.lastElementChild!.getBoundingClientRect().bottom),
    }));
    assert.deepEqual(layout, { overflow: 0, bottom: 42 }, "all rows fit above 12px of list padding and 30px of card padding");
}
