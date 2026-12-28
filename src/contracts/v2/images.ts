// Handwritten from the pinned v2 contract in SOURCE (`ImageCapabilities`). Only the fields that
// decide how a read sizes its artwork.
import { integer, object, string, WireError } from "./wire.ts";

export type ImageRenditionWidths = Readonly<Record<string, Readonly<Record<string, number>>>>;

export interface ImageCapabilities {
    readonly state: string;
    /** The one-size query parameter (`image_size`). */
    readonly param: string;
    readonly sizes: readonly string[];
    /** Artwork slot → the query parameter that takes its width in device pixels; empty on older servers. */
    readonly slotWidthParams: Readonly<Record<string, string>>;
    /** Optional cached rendition widths, omitted by older image-capability responses. */
    readonly widths?: ImageRenditionWidths;
}

export function decodeImageCapabilities(value: unknown): ImageCapabilities {
    const path = "image_capabilities";
    const obj = object(value, path);
    const sizes = obj.sizes;
    if (!Array.isArray(sizes) || sizes.some(size => typeof size !== "string")) throw new WireError(`${path}.sizes`, "strings");
    const slots: Record<string, string> = {};
    if (obj.slot_width_params !== undefined) {
        for (const [slot, name] of Object.entries(object(obj.slot_width_params, `${path}.slot_width_params`))) {
            if (typeof name !== "string") throw new WireError(`${path}.slot_width_params.${slot}`, "a string");
            slots[slot] = name;
        }
    }
    let widths: Record<string, Record<string, number>> | undefined;
    if (obj.widths !== undefined) {
        widths = {};
        for (const [slot, rawSizes] of Object.entries(object(obj.widths, `${path}.widths`))) {
            const sizesForSlot: Record<string, number> = {};
            for (const [size, rawWidth] of Object.entries(object(rawSizes, `${path}.widths.${slot}`))) {
                const width = integer({ width: rawWidth }, "width", `${path}.widths.${slot}`);
                if (width < 1) throw new WireError(`${path}.widths.${slot}.${size}`, "a positive integer");
                sizesForSlot[size] = width;
            }
            widths[slot] = sizesForSlot;
        }
    }
    return { state: string(obj, "state", path), param: string(obj, "param", path), sizes: sizes as string[], slotWidthParams: slots, ...(widths === undefined ? {} : { widths }) };
}

/** The widest slot width the server accepts (`maximum` on every `*_width` parameter). */
const MAX_SLOT_WIDTH = 7680;
const HERO_FILL_WIDTH = 1344;
const WATCH_PARTY_BACKDROP_WIDTH = 1920;
const LARGE_BACKDROP_WIDTH = 2560;

function slotPixels(capability: ImageCapabilities, slot: string, points: number, scale: number): number | undefined {
    const name = capability.slotWidthParams[slot];
    const pixels = Math.ceil(points * Math.max(scale, 1));
    if (name === undefined || name === "" || !Number.isFinite(pixels) || pixels < 1) return undefined;
    return Math.min(pixels, MAX_SLOT_WIDTH);
}

function heroBackdropPixels(capability: ImageCapabilities, scale: number): number | undefined {
    const pixels = slotPixels(capability, "backdrop", HERO_FILL_WIDTH, scale);
    if (pixels === undefined) return undefined;
    const advertisedLarge = capability.widths?.backdrop?.large;
    return Math.min(pixels, advertisedLarge ?? LARGE_BACKDROP_WIDTH);
}

/**
 * The `logo_width` entry for a logo drawn `points` CSS pixels wide, when the server takes per-slot
 * widths (silo-apple 1a7ccee `Shared/ImageSizeSelection.swift`). Nothing for an older or unknown server,
 * which keeps the response's one size.
 */
export function logoWidthQuery(capability: ImageCapabilities | undefined, points: number, scale: number): Record<string, string> {
    const name = capability?.state === "available" ? capability.slotWidthParams.logo : undefined;
    const pixels = Math.ceil(points * Math.max(scale, 1));
    if (name === undefined || name === "" || !Number.isFinite(pixels) || pixels < 1) return {};
    return { [name]: String(Math.min(pixels, MAX_SLOT_WIDTH)) };
}

/** ArtworkSurface.home (silo-apple 2f298bf3): medium row posters plus the full-width hero and title-logo slots. */
export function homeArtworkQuery(capability: ImageCapabilities | undefined, scale: number): Record<string, string> {
    const query: Record<string, string> = { image_size: "large", ...logoWidthQuery(capability, 880, scale) };
    if (capability?.state !== "available") return query;
    if (Object.keys(capability.slotWidthParams).length === 0 && capability.sizes.includes("large")) return { [capability.param]: "large" };
    if (capability.sizes.includes("medium")) query[capability.param] = "medium";
    const name = capability.slotWidthParams.backdrop;
    const pixels = heroBackdropPixels(capability, scale);
    if (name !== undefined && name !== "" && pixels !== undefined) query[name] = String(pixels);
    return query;
}

/** ArtworkSurface.watchParty (silo-apple 2f298bf3): a full-screen lobby backdrop and its 460 pt poster. */
export function watchPartyArtworkQuery(capability: ImageCapabilities | undefined, scale: number): Record<string, string> {
    if (capability?.state !== "available") return {};
    const query: Record<string, string> = {};
    for (const [slot, points] of [["backdrop", WATCH_PARTY_BACKDROP_WIDTH], ["poster", 460]] as const) {
        const name = capability.slotWidthParams[slot];
        const pixels = slotPixels(capability, slot, points, scale);
        if (name !== undefined && name !== "" && pixels !== undefined) query[name] = String(pixels);
    }
    return query;
}

/**
 * ArtworkSurface.detail on tvOS (silo-apple 5569b19 `Networking/ArtworkSurface.swift`): Home's hero and logo
 * widths, so opening an item reuses Home's backdrop, plus the 460 pt audiobook cover and the 200 pt cast photo
 * (`TVDetailCastRail.photoSize`). An unknown or unavailable capability adds nothing, which keeps Details' `large`.
 */
export function detailArtworkQuery(capability: ImageCapabilities | undefined, scale: number): Record<string, string> {
    if (capability?.state !== "available") return {};
    const query = homeArtworkQuery(capability, scale);
    for (const [slot, points] of [["poster", 460], ["photo", 200]] as const) {
        const name = capability.slotWidthParams[slot];
        const pixels = Math.ceil(points * Math.max(1, scale));
        if (name !== undefined && name !== "" && Number.isFinite(pixels)) query[name] = String(Math.min(pixels, MAX_SLOT_WIDTH));
    }
    return query;
}

/**
 * ArtworkSurface.episodes on tvOS (silo-apple 5569b19): `still` at `SiloTheme.thumbnailCardWidth`, 360 pt, and no
 * one-size entry. Nothing without a per-slot still width, which keeps the rail's `small` still.
 */
export function episodeArtworkQuery(capability: ImageCapabilities | undefined, scale: number): Record<string, string> {
    const name = capability?.state === "available" ? capability.slotWidthParams.still : undefined;
    const pixels = Math.ceil(360 * Math.max(1, scale));
    if (name === undefined || name === "" || !Number.isFinite(pixels)) return {};
    return { [name]: String(Math.min(pixels, MAX_SLOT_WIDTH)) };
}
