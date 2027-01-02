// Direct Left/Right adjustment for Settings rows, ported from silo-apple b4e4855e
// (TVSettingsComponents.swift:344-436, 616-768; TVSettingsPickerRequest.swift:12-30;
// TVPressCaptureView.swift:415).
import { systemClock, type Clock } from "../api/clock.ts";
import type { SettingValue } from "../contracts/v2/settings.ts";
import { KEY_REPEAT_GAP_MS, repeatsKey } from "./keys.ts";
import type { Choice } from "./settingsRows.ts";

export type StepDirection = "left" | "right";
export type StepOrder = "ascending" | "descending";
type Change = { readonly id: string; readonly value: SettingValue };

export interface AdjustmentControl {
    readonly choices: readonly Choice[];
    readonly current: SettingValue;
    /** True for sliders and color swatches that apply each step live; false for choice rows that preview during a hold and commit once on release. */
    readonly live: boolean;
    readonly order?: StepOrder;
    /** False when a pending target should not display as selected before confirmation (e.g. Always-on before choosing a language). */
    readonly showPending?: (value: SettingValue) => boolean;
    /** Runs synchronously when a choice is accepted, before queuing behind an in-flight write. */
    readonly onSelect?: (value: SettingValue) => void;
    readonly failed?: () => boolean;
    readonly waitReady?: () => Promise<void> | undefined;
    readonly save: (value: SettingValue) => void | Promise<void>;
}

type Press = { key: StepDirection; id?: string; last: number; stopRepeat?: () => void; stopExpire?: () => void; held?: boolean; preview?: Change };
type Queued = { readonly value: SettingValue; readonly control: AdjustmentControl };

/** TVPressCaptureView.swift:415 holdThreshold (0.3 s). */
export const SETTINGS_HOLD_MS = 300;
/** TVSettingsComponents.swift:641 hold repeat interval (120 ms). */
export const SETTINGS_REPEAT_MS = 120;

export function sameSettingValue(a: SettingValue, b: SettingValue): boolean {
    return typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function neighbor(choices: readonly Choice[], current: SettingValue, key: StepDirection, order?: StepOrder): Choice | undefined {
    if (choices.length === 0) return undefined;
    if (order === "ascending" && typeof current === "number") {
        if (key === "right") return choices.find(([value]) => typeof value === "number" && value > current);
        for (let i = choices.length - 1; i >= 0; i--) {
            const choice = choices[i];
            if (choice !== undefined && typeof choice[0] === "number" && choice[0] < current) return choice;
        }
        return undefined;
    }
    if (order === "descending") {
        if (current === null) return key === "right" ? choices.find(([value]) => typeof value === "number") : undefined;
        if (typeof current === "number") {
            if (key === "right") return choices.find(([value]) => typeof value === "number" && value < current);
            for (let i = choices.length - 1; i >= 0; i--) {
                const choice = choices[i];
                if (choice !== undefined && typeof choice[0] === "number" && choice[0] > current) return choice;
            }
            return choices.find(([value]) => value === null);
        }
    }
    const index = choices.findIndex(([value]) => sameSettingValue(value, current));
    if (index < 0) return key === "right" ? choices[0] : choices[choices.length - 1];
    return choices[index + (key === "right" ? 1 : -1)];
}

export function atEdge(choices: readonly Choice[], current: SettingValue, key: StepDirection, order?: StepOrder): boolean {
    return neighbor(choices, current, key, order) === undefined;
}

// Repaints replace the buttons, so a press and its queued writes belong to a logical row id, never to a DOM node.
export class SettingsAdjustment {
    readonly controls = new Map<string, AdjustmentControl>();
    private press: Press | undefined;
    private active: { readonly id: string; readonly value: SettingValue; readonly control: AdjustmentControl } | undefined;
    private readonly queued = new Map<string, Queued>();
    private draining = false;
    private stopped = false;
    private readonly render: () => void;
    private readonly failed: () => boolean;
    private readonly clock: Clock;

    constructor(render: () => void, failed: () => boolean, clock: Clock = systemClock) {
        this.render = render;
        this.failed = failed;
        this.clock = clock;
    }

    value(id: string, saved: SettingValue): SettingValue {
        const preview = this.press?.preview;
        if (preview?.id === id) return preview.value;
        const queued = this.queued.get(id);
        if (queued !== undefined && (queued.control.showPending?.(queued.value) ?? true)) return queued.value;
        if (this.active?.id === id && (this.active.control.showPending?.(this.active.value) ?? true)) return this.active.value;
        return saved;
    }

    /** True while this row is previewing a hold or displaying a queued/in-flight choice instead of its saved value. */
    hasOverride(id: string): boolean {
        if (this.press?.preview?.id === id) return true;
        const queued = this.queued.get(id);
        if (queued !== undefined && (queued.control.showPending?.(queued.value) ?? true)) return true;
        return this.active?.id === id && (this.active.control.showPending?.(this.active.value) ?? true);
    }

    /** Live/preview overrides for any row matching a prefix (used to keep the docked subtitle sample in sync). */
    overrides(prefix: string): ReadonlyMap<string, SettingValue> {
        const map = new Map<string, SettingValue>();
        if (this.active !== undefined && this.active.id.startsWith(prefix) && (this.active.control.showPending?.(this.active.value) ?? true)) {
            map.set(this.active.id, this.active.value);
        }
        for (const [id, entry] of this.queued) {
            if (id.startsWith(prefix) && (entry.control.showPending?.(entry.value) ?? true)) {
                map.delete(id);
                map.set(id, entry.value);
            }
        }
        const preview = this.press?.preview;
        if (preview !== undefined && preview.id.startsWith(prefix)) {
            map.delete(preview.id);
            map.set(preview.id, preview.value);
        }
        return map;
    }

    saving(id: string): boolean { return this.active?.id === id || this.queued.has(id); }

    down(event: KeyboardEvent, key: StepDirection, id: string | undefined): boolean {
        const now = this.clock.now();
        const last = this.press;
        if (last?.key === key && repeatsKey(event, now, last.last)) {
            last.last = now;
            this.expire(last);
            return true;
        }
        this.cancel();
        if (event.repeat) return true;
        const press: Press = { key, last: now };
        this.press = press;
        this.expire(press);
        if (id === undefined || !this.controls.has(id)) return false;
        press.id = id;
        // TVPressCaptureView and TVSettingsAdjustment distinguish a tap on release from a hold.
        const repeat = (): void => {
            if (this.press !== press) return;
            press.held = true;
            if (this.step(press, id)) {
                this.expire(press);
                press.stopRepeat = this.clock.schedule(repeat, SETTINGS_REPEAT_MS);
            }
        };
        press.stopRepeat = this.clock.schedule(repeat, SETTINGS_HOLD_MS);
        return true;
    }

    private expire(press: Press): void {
        press.stopExpire?.();
        press.stopExpire = this.clock.schedule(() => {
            if (this.press === press) this.cancel();
        }, KEY_REPEAT_GAP_MS);
    }

    private step(press: Press, id: string): boolean {
        const control = this.controls.get(id);
        if (!control) return false;
        const next = neighbor(control.choices, this.value(id, control.current), press.key, control.order);
        if (!next) return false;
        const change: Change = { id, value: next[0] };
        if (press.held && !control.live) {
            press.preview = change;
            this.render();
        } else void this.commit(change, control);
        return true;
    }

    up(key: string | undefined): void {
        const press = this.press;
        if (!press || press.key !== key) return;
        this.clearPress();
        if (press.id === undefined) return;
        if (!press.held) this.step(press, press.id);
        else if (press.preview) {
            const control = this.controls.get(press.id);
            if (control?.choices.some(([value]) => sameSettingValue(value, press.preview!.value))) void this.commit(press.preview, control);
            else this.render();
        }
    }

    private async commit(change: Change, control: AdjustmentControl): Promise<void> {
        if (this.stopped) return;
        const currentControl = this.controls.get(change.id) ?? control;
        currentControl.onSelect?.(change.value);
        if (this.draining) {
            this.queued.delete(change.id);
            this.queued.set(change.id, { value: change.value, control: currentControl });
            this.render();
            return;
        }
        this.draining = true;
        let next: { readonly id: string; readonly value: SettingValue; readonly control: AdjustmentControl } | undefined = {
            id: change.id, value: change.value, control: currentControl,
        };
        try {
            while (next !== undefined && !this.stopped && this.draining) {
                this.active = next;
                const live = this.controls.get(next.id) ?? next.control;
                const ready = live.waitReady?.();
                if (ready !== undefined) {
                    this.render();
                    await ready;
                    if (this.stopped || !this.draining) break;
                    const preFailed = (this.controls.get(next.id)?.failed ?? next.control.failed ?? this.failed)();
                    if (preFailed) { this.queued.clear(); break; }
                }
                if (this.stopped || !this.draining) break;
                if (this.queued.has(next.id)) {
                    const entry = this.queued.entries().next().value;
                    if (entry === undefined) break;
                    this.queued.delete(entry[0]);
                    next = { id: entry[0], value: entry[1].value, control: entry[1].control };
                    continue;
                }
                await (this.controls.get(next.id) ?? next.control).save(next.value);
                if (this.stopped || !this.draining) break;
                const postFailed = (this.controls.get(next.id)?.failed ?? next.control.failed ?? this.failed)();
                if (postFailed) { this.queued.clear(); break; }
                let popped: [string, Queued] | undefined;
                while (this.queued.size > 0) {
                    const entry = this.queued.entries().next().value;
                    if (entry === undefined) break;
                    this.queued.delete(entry[0]);
                    if (entry[0] === next.id && sameSettingValue(entry[1].value, next.value)) continue;
                    popped = entry;
                    break;
                }
                if (popped === undefined) break;
                next = { id: popped[0], value: popped[1].value, control: popped[1].control };
            }
        } catch {
            // Swallow unexpected rejections from save/waitReady so fire-and-forget commits never crash the screen;
            // finally clears remaining queued edits and repaints the confirmed state.
            this.queued.clear();
        } finally {
            this.active = undefined;
            this.queued.clear();
            this.draining = false;
            if (!this.stopped) this.render();
        }
    }

    focus(id: string | undefined): void {
        if (this.press?.id !== undefined && this.press.id !== id) this.cancel();
    }

    private clearPress(): void {
        this.press?.stopRepeat?.();
        this.press?.stopExpire?.();
        this.press = undefined;
    }

    cancel(): void {
        const repaint = this.press?.preview !== undefined;
        this.clearPress();
        if (repaint && !this.stopped) this.render();
    }

    stop(): void {
        this.stopped = true;
        this.clearPress();
        this.active = undefined;
        this.queued.clear();
        this.draining = false;
    }
}
