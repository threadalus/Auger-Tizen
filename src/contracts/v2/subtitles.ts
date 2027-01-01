import { integer, object, string, WireError } from "./wire.ts";

export type SubtitleRange = "sdr" | "hdr";
export type SubtitleBrightness = Readonly<Partial<Record<SubtitleRange | "dolbyVision", number>>>;

export function decodeSubtitleBrightness(value: unknown): SubtitleBrightness {
    const levels = object(value, "subtitle_brightness");
    const keys = Object.keys(levels);
    if (keys.length === 0 || keys.some(key => !["sdr", "hdr", "dolbyVision"].includes(key))) {
        throw new WireError("subtitle_brightness", "at least one known video range");
    }
    for (const key of keys) {
        const percent = integer(levels, key, "subtitle_brightness");
        if (percent < 10 || percent > 100) throw new WireError("subtitle_brightness", "a percentage from 10 to 100");
    }
    return levels as SubtitleBrightness;
}

/** Apple fills ranges omitted from a valid sparse response before copying it to this TV. */
export function completeSubtitleBrightness(value: unknown): Required<SubtitleBrightness> {
    return { sdr: 100, hdr: 100, dolbyVision: 100, ...decodeSubtitleBrightness(value) };
}

export function sameSubtitleBrightness(left: unknown, right: unknown): boolean {
    const a = decodeSubtitleBrightness(left);
    const b = decodeSubtitleBrightness(right);
    return a.sdr === b.sdr && a.hdr === b.hdr && a.dolbyVision === b.dolbyVision;
}

export interface SubtitleAppearance {
    readonly fontSize: "small" | "medium" | "large" | "xlarge" | "xxlarge";
    readonly fontFamily: string;
    readonly fontColor: string;
    readonly backgroundColor: string;
    readonly backgroundStyle: "box" | "shadow" | "outline" | "none";
    readonly backgroundOpacity: number;
    readonly textOpacity: number;
    readonly textOutline: boolean;
    readonly textOutlineColor: string;
    readonly position: "bottom" | "lower-third" | "top";
}

export const DEFAULT_APPEARANCE: SubtitleAppearance = {
    fontSize: "large", fontFamily: "sans-serif", fontColor: "#ffffff", backgroundColor: "#000000", backgroundStyle: "box",
    backgroundOpacity: 75, textOpacity: 100, textOutline: false, textOutlineColor: "#000000", position: "bottom",
};

export function decodeAppearance(value: unknown, profileId: string): SubtitleAppearance {
    const body = object(value, "subtitle_appearance");
    if (string(body, "profile_id", "subtitle_appearance") !== profileId) throw new Error("Subtitle profile mismatch");
    const effective = string(body, "effective_value", "subtitle_appearance");
    const raw = effective === "" ? {} : object(JSON.parse(effective) as unknown, "appearance");
    const result = { ...DEFAULT_APPEARANCE, ...raw };
    if (!["small", "medium", "large", "xlarge", "xxlarge"].includes(String(result.fontSize)) || !["bottom", "lower-third", "top"].includes(String(result.position)) || !["box", "shadow", "outline", "none"].includes(String(result.backgroundStyle))) throw new Error("Invalid subtitle style");
    for (const key of ["fontColor", "backgroundColor", "textOutlineColor"] as const) if (typeof result[key] !== "string" || !/^#[0-9a-f]{6}$/i.test(result[key])) throw new Error("Invalid subtitle color");
    if (typeof result.fontFamily !== "string" || result.fontFamily.length > 64 || !/^[^\x00-\x1f"'(){};:,\\/ ][^\x00-\x1f"'(){};:,\\/]*$/.test(result.fontFamily)) throw new Error("Invalid subtitle font");
    for (const key of ["backgroundOpacity", "textOpacity"] as const) if (!Number.isInteger(result[key]) || Number(result[key]) < (key === "textOpacity" ? 1 : 0) || Number(result[key]) > 100) throw new Error("Invalid subtitle opacity");
    if (typeof result.textOutline !== "boolean") throw new Error("Invalid subtitle outline");
    return result as SubtitleAppearance;
}

/** ASS keypad alignment (1 bottom left, 9 top right), optionally anchored to a fraction of the picture. */
export interface SubtitlePlacement {
    readonly alignment: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
    readonly position?: { readonly x: number; readonly y: number };
}

export interface SubtitleCue { readonly start: number; readonly end: number; readonly text: string; readonly placement?: SubtitlePlacement }

function decimal(value: string): number {
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) ? Number(value) : NaN;
}

function fraction(value: string, scale: number): number | undefined {
    const ratio = decimal(value) / scale;
    return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : undefined;
}

// Apple's WebVTT placement uses the nearer edge for percentages and only the sign of a line number.
function webVttPlacement(settings: string): SubtitlePlacement | undefined {
    let column: 0 | 1 | 2 | undefined, row: 0 | 1 | 2 | undefined;
    let x: number | undefined, y: number | undefined;
    for (const setting of settings.toLowerCase().split(/\s+/)) {
        const colon = setting.indexOf(":");
        if (colon < 0) continue;
        const name = setting.slice(0, colon), value = setting.slice(colon + 1);
        if (name === "vertical" && (value === "lr" || value === "rl")) return undefined;
        if (name === "align") {
            if (value === "start" || value === "left") column = 0;
            else if (value === "center" || value === "centre" || value === "middle") column = 1;
            else if (value === "end" || value === "right") column = 2;
        }
        if (name !== "line" && name !== "position") continue;
        const [amount = "", anchor] = value.split(",");
        if (amount.endsWith("%")) {
            const percent = fraction(amount.slice(0, -1), 100);
            if (percent === undefined) return undefined;
            if (name === "position") {
                x = percent;
                continue;
            }
            y = percent;
            row = y >= 0.5 ? 0 : 2;
        } else {
            if (name !== "line" || !/^[+-]?\d+$/.test(amount) || !Number.isSafeInteger(Number(amount))) return undefined;
            y = undefined;
            row = Number(amount) < 0 ? 0 : 2;
        }
        if (anchor === "start") row = 2;
        else if (anchor === "center" || anchor === "centre" || anchor === "middle") row = 1;
        else if (anchor === "end") row = 0;
    }
    if (row === undefined && column === undefined && x === undefined) return undefined;
    const alignment = ((row ?? 0) * 3 + (column ?? 1) + 1) as SubtitlePlacement["alignment"];
    return y === undefined ? { alignment } : { alignment, position: { x: x ?? (column ?? 1) / 2, y } };
}

function assPlacement(body: string, width: number, height: number): SubtitlePlacement | undefined {
    let alignment: SubtitlePlacement["alignment"] | undefined;
    let position: SubtitlePlacement["position"];
    for (const block of body.match(/\{[^{}]*\}/g) ?? []) {
        for (const tag of block.slice(1, -1).split("\\").slice(1)) {
            if (/^an[1-9]$/.test(tag)) alignment = Number(tag[2]) as SubtitlePlacement["alignment"];
            if (!tag.startsWith("pos")) continue;
            const point = /^pos\(([^,]*),([^,]*)\)$/.exec(tag);
            const x = fraction(point?.[1]?.trim() ?? "", width);
            const y = fraction(point?.[2]?.trim() ?? "", height);
            if (x === undefined || y === undefined) return undefined;
            position = { x, y };
        }
    }
    if (position) return { alignment: alignment ?? 2, position };
    return alignment === undefined ? undefined : { alignment };
}

function seconds(value: string): number {
    const parts = value.trim().replace(",", ".").split(":").map(Number);
    return parts.length === 3 ? (parts[0] ?? NaN) * 3600 + (parts[1] ?? NaN) * 60 + (parts[2] ?? NaN) : parts.length === 2 ? (parts[0] ?? NaN) * 60 + (parts[1] ?? NaN) : NaN;
}

export function decodeCues(text: string, format: string, origin: number): readonly SubtitleCue[] {
    const cues: SubtitleCue[] = [];
    const add = (start: number, end: number, text: string, placement?: SubtitlePlacement): void => {
        if (Number.isFinite(start) && Number.isFinite(end) && end > start) cues.push({ start: start + origin, end: end + origin, text, ...(placement && { placement }) });
    };
    const plain = (text: string): string => text.replace(/<[^>]*>/g, "").replace(/&(?:amp|lt|gt|nbsp|quot|apos);/g, entity => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&nbsp;": " ", "&quot;": '"', "&apos;": "'" })[entity] ?? entity).replace(/\n+$/, "");
    if (format === "vtt" || format === "webvtt" || format === "srt") {
        for (const block of text.replace(/^\uFEFF/, "").replace(/\r/g, "").split(/\n\s*\n/)) {
            const trimmed = block.trim();
            if (trimmed === "" || trimmed.startsWith("WEBVTT") || /^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(trimmed)) continue;
            const lines = block.split("\n");
            const index = lines.findIndex(line => line.includes(" --> "));
            const timing = lines[index]?.match(/^(\S+)\s+-->\s+(\S+)(.*)/);
            if (timing) add(seconds(timing[1] ?? ""), seconds(timing[2] ?? ""), plain(lines.slice(index + 1).join("\n")),
                format !== "srt" && timing[3] ? webVttPlacement(timing[3]) : undefined);
        }
    } else if (format === "ass" || format === "ssa") {
        let fields: string[] = [];
        let section = "", width = NaN, height = NaN;
        for (const line of text.replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
            if (line.startsWith("[")) {
                section = line.trim().toLowerCase();
                // Apple's fallback canvas when either script dimension is missing or invalid.
                if (section === "[events]" && !(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) {
                    width = 384;
                    height = 288;
                }
            }
            if (section === "[script info]") {
                const field = line.trim().toLowerCase();
                if (field.startsWith("playresx:")) width = decimal(field.slice(9).trim());
                if (field.startsWith("playresy:")) height = decimal(field.slice(9).trim());
            }
            if (section !== "[events]") continue;
            if (/^Format:/i.test(line)) fields = line.slice(7).split(",").map(field => field.trim().toLowerCase());
            if (!/^Dialogue:/i.test(line) || fields[fields.length - 1] !== "text") continue;
            const parts = line.slice(9).split(",");
            const body = parts.slice(fields.length - 1).join(",");
            if (/\\p\s*\+?0*[1-9]/.test(body)) continue;
            add(seconds(parts[fields.indexOf("start")] ?? ""), seconds(parts[fields.indexOf("end")] ?? ""),
                body.replace(/\{[^{}]*\}/g, "").replace(/\\[Nn]/g, "\n").replace(/\\h/g, " "),
                assPlacement(body, width, height));
        }
    } else throw new Error("Unsupported subtitle format");
    return cues.sort((a, b) => a.start - b.start);
}
