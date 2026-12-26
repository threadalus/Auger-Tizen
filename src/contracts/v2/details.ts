// Handwritten from the pinned v2 contract in SOURCE. Only fields displayed on Details.
import type { MessageKey } from "../../i18n/translate.ts";
import { boolean, integer, object, optionalString, string, WireError } from "./wire.ts";

export interface Credit {
    readonly id: string | undefined;
    readonly name: string;
    readonly role: string;
    readonly photoUrl: string | undefined;
}

export interface DetailExtras {
    readonly logoUrl: string | undefined;
    readonly cast: readonly Credit[];
    readonly crew: readonly Credit[];
    readonly ratings: readonly { readonly name: string; readonly display: string }[];
    /** `label` is a catalog key, so the label reads in the language shown when the page draws. */
    /** A fact is text, or a calendar date (`YYYY-MM-DD`) the screen formats in the shown language. */
    /** The first network, for the full description. */
    readonly network?: string | undefined;
    readonly facts: readonly ({ readonly label: MessageKey; readonly value: string } | { readonly label: MessageKey; readonly date: string })[];
}

function entries(value: unknown, path: string): unknown[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new WireError(path, "an array");
    return value;
}

export function decodeDetailExtras(value: unknown): DetailExtras {
    const obj = object(value, "item_detail");
    const credits = (key: "cast" | "crew"): Credit[] => entries(obj[key], `item_detail.${key}`).map((value, index) => {
        const path = `item_detail.${key}[${index}]`;
        const credit = object(value, path);
        if (key === "cast") integer(credit, "order", path);
        return { id: optionalString(credit, "person_id", path), name: string(credit, "name", path), role: string(credit, key === "cast" ? "character" : "job", path), photoUrl: optionalString(credit, "photo_url", path) };
    });
    let network: string | undefined;
    const facts: ({ label: MessageKey; value: string } | { label: MessageKey; date: string })[] = [];
    for (const [key, label] of [["studios", "detail.studio"], ["networks", "detail.network"], ["countries", "detail.country"]] as const) {
        const values = entries(obj[key], `item_detail.${key}`).map((value) => {
            if (typeof value !== "string") throw new WireError(`item_detail.${key}`, "strings");
            return value;
        });
        if (key === "networks") network = values[0];
        if (values.length > 0) facts.push({ label, value: values.slice(0, 3).join(", ") });
    }
    for (const [key, label] of [["air_date", "detail.aired"], ["release_date", "detail.released"], ["first_air_date", "detail.firstAired"], ["last_air_date", "detail.lastAired"]] as const) {
        const raw = optionalString(obj, key, "item_detail");
        if (raw === undefined) continue;
        const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
        if (match === null) continue;
        facts.push({ label, date: `${match[1]}-${match[2]}-${match[3]}` });
    }
    return {
        logoUrl: optionalString(obj, "logo_url", "item_detail"), cast: credits("cast"), crew: credits("crew"), network, facts,
        ratings: entries(obj.ratings, "item_detail.ratings").map((value, index) => {
            const path = `item_detail.ratings[${index}]`;
            const rating = object(value, path);
            return { name: string(rating, "name", path), display: string(rating, "display", path) };
        }),
    };
}

export interface Person {
    readonly id: string;
    readonly name: string;
    readonly bio: string | undefined;
    readonly photoUrl: string | undefined;
    readonly photoThumbhash: string | undefined;
    readonly birthDate: string | undefined;
    readonly deathDate: string | undefined;
    readonly birthplace: string | undefined;
    readonly tmdbId?: string | undefined;
    readonly imdbId?: string | undefined;
    readonly tvdbId?: string | undefined;
}

export function decodePerson(value: unknown): Person {
    const obj = object(value, "person");
    return { id: string(obj, "id", "person"), name: string(obj, "name", "person"), bio: optionalString(obj, "bio", "person"), photoUrl: optionalString(obj, "photo_url", "person"), photoThumbhash: optionalString(obj, "photo_thumbhash", "person"), birthDate: optionalString(obj, "birth_date", "person"), deathDate: optionalString(obj, "death_date", "person"), birthplace: optionalString(obj, "birthplace", "person"), tmdbId: optionalString(obj, "tmdb_id", "person"), imdbId: optionalString(obj, "imdb_id", "person"), tvdbId: optionalString(obj, "tvdb_id", "person") };
}

export function decodePeople(value: unknown): Person[] {
    const obj = object(value, "people");
    if (!Array.isArray(obj.items)) throw new WireError("people.items", "an array");
    return obj.items.map(decodePerson);
}

export function decodePersonalCapability(value: unknown): boolean {
    const obj = object(value, "personal_capability");
    const state = string(obj, "state", "personal_capability");
    const allowed = boolean(obj, "allowed", "personal_capability");
    const membership = boolean(obj, "membership_supported", "personal_capability");
    return state === "available" && allowed && membership;
}

export function decodeMembership(value: unknown): { readonly id: string; readonly member: boolean } {
    const obj = object(value, "membership");
    return { id: string(obj, "item_id", "membership"), member: boolean(obj, "is_member", "membership") };
}
