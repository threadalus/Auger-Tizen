import type { AvatarCategory } from "../contracts/v2/avatarCatalog.ts";
import { translate } from "../i18n/translate.ts";

// Shared with silo-apple ProfileAvatarPresets and silo-server web profile-avatars (AGPL).
/** Each style's id, and the catalog key for its name (silo-apple `ProfileAvatarStyle.title`). */
export const PROFILE_STYLES = [["identicon", "profiles.avatarStyle.identicon"], ["initials", "profiles.avatarStyle.initials"], ["bottts-neutral", "profiles.avatarStyle.bottts"], ["fun-emoji", "profiles.avatarStyle.funEmoji"], ["pixel-art-neutral", "profiles.avatarStyle.pixelArt"]] as const;
const ADJECTIVES = ["cosmic", "jelly", "starlight", "mango", "bubble", "neon", "marble", "comet", "snappy", "pepper", "glimmer", "ripple", "pocket", "candy", "ember", "mochi", "sprout", "twinkle", "whiz", "plasma", "mint", "velvet", "crunchy", "sunbeam", "toffee", "splash", "boomer", "lunar", "fizzy", "biscuit", "rocket", "cobalt"];
const NOUNS = ["otter", "rocket", "fox", "cookie", "gecko", "bunny", "penguin", "puffin", "tiger", "panda", "saturn", "wizard", "skater", "nebula", "robot", "pirate", "meteor", "sprite", "pebble", "nova", "dragon", "donut", "parrot", "panther", "goblin", "muffin", "laser", "pickle", "falcon", "sunset", "toaster", "bandit"];

export function profilePresets(style: string, batch: number): string[] {
    return Array.from({ length: 18 }, (_, index) => `preset:dicebear:${style}:${ADJECTIVES[(batch * 7 + index * 3 + style.length) % ADJECTIVES.length]}-${NOUNS[(batch * 11 + index * 5 + style.length * 2) % NOUNS.length]}`);
}

// ProfileAvatarCatalog.legacyCategories (silo-apple 39fedb9). Newer farm pictures require a catalog.
const FARM_GROUPS = [
    ["profiles.farm.animals", [
        "profiles.farm.cow", "profiles.farm.hen", "profiles.farm.pig", "profiles.farm.sheep",
        "profiles.farm.horse", "profiles.farm.sheepdog", "profiles.farm.cat", "profiles.farm.duck",
        "profiles.farm.goat", "profiles.farm.donkey", "profiles.farm.rabbit", "profiles.farm.alpaca",
    ]],
    ["profiles.farm.farmers", [
        "profiles.farm.bea", "profiles.farm.otis", "profiles.farm.june", "profiles.farm.kit",
        "profiles.farm.dev", "profiles.farm.rosa", "profiles.farm.max", "profiles.farm.malik",
        "profiles.farm.hana", "profiles.farm.samir", "profiles.farm.lou", "profiles.farm.amina",
        "profiles.farm.tala", "profiles.farm.luis", "profiles.farm.mei", "profiles.farm.arun",
    ]],
    ["profiles.farm.harvest", [
        "profiles.farm.corn", "profiles.farm.pumpkin", "profiles.farm.apple", "profiles.farm.carrot",
    ]],
    ["profiles.farm.buildings", [
        "profiles.farm.barn", "profiles.farm.silo", "profiles.farm.windmill", "profiles.farm.farmhouse",
    ]],
    ["profiles.farm.machines", [
        "profiles.farm.tractor", "profiles.farm.harvester", "profiles.farm.pickup", "profiles.farm.loader",
    ]],
] as const;

export function builtInAvatars(): AvatarCategory[] {
    const prefix = "profiles.farm.";
    return FARM_GROUPS.map(([group, keys]) => ({
        id: group.slice(prefix.length),
        label: translate(group),
        presets: keys.map(key => {
            const id = `farm-${key.slice(prefix.length)}`;
            return { reference: `preset:${id}`, label: translate(key), url: `/profile-avatars/${id}.png` };
        }),
    }));
}
