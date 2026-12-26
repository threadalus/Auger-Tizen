import { nonEmptyString, object, optionalString, string, WireError } from "./wire.ts";

export interface AvatarPreset {
    readonly reference: string;
    readonly label: string;
    readonly url: string;
}

export interface AvatarCategory {
    readonly id: string;
    readonly label: string;
    readonly presets: readonly AvatarPreset[];
}

function signedPicture(id: string, signed: string | undefined): string | undefined {
    const prefix = `/api/v2/profile-avatars/${id}.`;
    if (signed?.startsWith(prefix) && /^[0-9a-f]{32}\.png\?exp=\d+&sig=[A-Za-z0-9_-]+$/.test(signed.slice(prefix.length))) return signed;
    return undefined;
}

/** The signed PNG must name this preset. Older builds only serve its static file. */
export function farmPicture(id: string, signed?: string): string | undefined {
    if (!/^farm-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) return undefined;
    return signedPicture(id, signed) ?? `/profile-avatars/${id}.png`;
}

function label(item: ReturnType<typeof object>, path: string): string {
    const value = string(item, "label", path);
    if (!value.trim()) throw new WireError(`${path}.label`, "a non-blank label");
    return value;
}

export function decodeAvatarCatalog(value: unknown): AvatarCategory[] {
    const { categories } = object(value, "avatar_catalog");
    if (!Array.isArray(categories) || !categories.length) throw new WireError("categories", "avatar categories");
    const categoryIds = new Set<string>();
    const presetIds = new Set<string>();
    return categories.map((entry: unknown, index) => {
        const path = `categories[${index}]`;
        const category = object(entry, path);
        const id = nonEmptyString(category, "id", path);
        if (!id.trim() || categoryIds.has(id)) throw new WireError(`${path}.id`, "a unique category");
        categoryIds.add(id);
        if (!Array.isArray(category.presets) || !category.presets.length) throw new WireError(`${path}.presets`, "avatar presets");
        const presets = category.presets.map((raw: unknown, position): AvatarPreset => {
            const at = `${path}.presets[${position}]`;
            const item = object(raw, at);
            const preset = nonEmptyString(item, "id", at);
            const url = string(item, "url", at);
            if (presetIds.has(preset) || farmPicture(preset) !== url) throw new WireError(at, "a unique farm preset and its PNG");
            presetIds.add(preset);
            const signed = signedPicture(preset, optionalString(item, "image_url", at));
            return { reference: `preset:${preset}`, label: label(item, at), url: signed ?? url };
        });
        return { id, label: label(category, path), presets };
    });
}
