import assert from "node:assert/strict";
import { test } from "node:test";
import { digitKey } from "../../src/ui/keys.ts";

const press = (key: string, keyCode: number, held = {}): KeyboardEvent =>
    ({ key, keyCode, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...held }) as KeyboardEvent;

test("a number button is read by name, then by its remote or number pad code", () => {
    for (let digit = 0; digit <= 9; digit++) {
        const expected = String(digit);
        assert.equal(digitKey(press(expected, 0)), expected);
        for (const name of ["", "Unidentified"]) {
            assert.equal(digitKey(press(name, 48 + digit)), expected);
            assert.equal(digitKey(press(name, 96 + digit)), expected);
        }
        for (const modifier of ["shiftKey", "ctrlKey", "altKey", "metaKey"]) assert.equal(digitKey(press(expected, 48 + digit, { [modifier]: true })), undefined);
    }
    for (const [key, code] of [["", 47], ["", 58], ["", 95], ["", 106], ["a", 65], ["Insert", 96], ["ArrowUp", 38], ["Enter", 13], ["", 10009]] as const) {
        assert.equal(digitKey(press(key, code)), undefined, `${key} ${code}`);
    }
});
