import type { ProfileSummary } from "../contracts/v2/wire.ts";
import { farmPicture } from "../contracts/v2/avatarCatalog.ts";
import { isolated } from "../i18n/direction.ts";
import { translate, translateTv } from "../i18n/translate.ts";
import { remoteKey } from "./keys.ts";
import { navigationAvatar } from "./navigationAvatar.ts";
import { menuIcon, navigationIcon } from "./navigationIcon.ts";
import { button, el, type Control, type Screen } from "./screen.ts";

// ProfileTilePalette and tvOS sizing, silo-apple 1a7ccee.
const PALETTE = [[217, 117, 97], [102, 143, 184], [176, 138, 102], [117, 158, 133], [199, 122, 133], [143, 122, 184], [92, 148, 158], [199, 163, 97]] as const;

/** Apple ProfileAvatarResolver: an SVG avatar URL is declined, and a preset then resolves to its flat PNG. */
export function avatarReference(profile: Pick<ProfileSummary, "avatarUrl" | "avatar">): string | undefined {
    const raw = profile.avatar?.trim();
    // Keep the configured reverse-proxy prefix when artworkUrl resolves a server path.
    if (raw?.startsWith("preset:farm-")) return farmPicture(raw.slice("preset:".length), profile.avatarUrl)?.slice(1);
    const url = profile.avatarUrl;
    if (url && !/(\.svg|\/svg)(\?|$)/i.test(url)) return url.startsWith("/") ? `.${url}` : url;
    const preset = /^preset:dicebear:([^:]+):(.+)$/.exec(raw ?? "");
    if (preset !== null) return `https://api.dicebear.com/9.x/${encodeURIComponent(preset[1] ?? "")}/png?seed=${encodeURIComponent(preset[2] ?? "")}&size=440`;
    if (/^(upload|preset):/i.test(raw ?? "")) return undefined;
    return raw !== undefined && (raw.includes("/") || /\.(png|jpe?g|webp|gif|svg|avif)(?:\?|$)/i.test(raw)) ? raw : undefined;
}

/** Apple ProfileAvatarView `displayAvatarText`: an emoji or other text avatar, never an image or `upload:` reference. */
export function avatarText(profile: Pick<ProfileSummary, "avatar">): string | undefined {
    const raw = profile.avatar?.trim() ?? "";
    return raw === "" || /^upload:|^preset:|\/|\.(png|jpe?g|webp|gif|svg|avif)(?:\?|$)/i.test(raw) ? undefined : raw;
}

export function profileAvatar(profile: ProfileSummary, baseUrl: string, size = 220): HTMLElement {
    const text = avatarText(profile);
    const avatar = navigationAvatar(profile.name, avatarReference(profile), baseUrl, size, text ?? Array.from(profile.name.trim())[0]?.toUpperCase() ?? "?");
    avatar.classList.add("profile-avatar");
    if (text !== undefined) avatar.classList.add("profile-avatar-text");
    let tintIndex = 5381 % PALETTE.length;
    for (const byte of new TextEncoder().encode(profile.id)) tintIndex = (tintIndex * 33 + byte) % PALETTE.length;
    const tint = PALETTE[tintIndex] ?? PALETTE[0];
    const light = tint.map(channel => Math.round(channel * 0.65 + 255 * 0.35));
    const dark = tint.map(channel => Math.round(channel * 0.55));
    avatar.style.background = `radial-gradient(circle ${Math.round(176 * size / 220)}px at 30% 25%, rgb(${light.join(",")}), rgb(${tint.join(",")}), rgb(${dark.join(",")}))`;
    return avatar;
}

interface PickerOptions {
    readonly profiles: readonly ProfileSummary[];
    readonly baseUrl: string;
    readonly accountName: string | undefined;
    readonly rememberedId: string | undefined;
    readonly focus: string;
    readonly managing?: boolean;
    readonly manage: () => void;
    readonly choose: (profile: ProfileSummary) => void;
    readonly add: () => void;
    readonly changeServer: () => void;
    readonly signOut: () => void;
    readonly back: (() => void) | undefined;
}

export interface ProfileFooterOptions {
    readonly row: number;
    /** Number of columns in the profile grid, so the footer aligns with its right edge. */
    readonly columns?: number;
    readonly changeKey?: "change-server" | "change-account";
    readonly landing?: boolean;
    readonly changeServer: () => void;
    readonly signOut: () => void;
    readonly upTarget?: () => HTMLElement | undefined;
}

export interface ProfileFooter {
    readonly element: HTMLElement;
    readonly controls: readonly Control[];
}

/** Shared Change account / Sign out footer (ProfileSelectionView.swift footerActions). */
export function profileFooter(options: ProfileFooterOptions): ProfileFooter {
    const footer = el("div", "profile-footer");
    const change = button(options.changeKey ?? "change-server", translate("profiles.changeAccount"), options.changeServer);
    const out = button("signout", translate("common.signOut"), options.signOut);
    // ProfileSelectionView labels Change account with SF Symbol person.2, the two-person glyph Switch Profile uses.
    change.element.prepend(navigationIcon("switch-profile"));
    // Apple draws Sign Out as rectangle.portrait.and.arrow.forward, a box with a gap for its arrow; the line drawing was an open bracket.
    out.element.prepend(menuIcon("signout"));
    footer.append(change.element, out.element);
    if (options.upTarget !== undefined) {
        footer.addEventListener("keydown", event => {
            const target = options.upTarget?.();
            if (remoteKey(event) !== "up" || target?.isConnected !== true) return;
            event.preventDefault();
            event.stopPropagation();
            target.focus();
        });
    }
    return {
        element: footer,
        controls: [
            { ...change, row: options.row, column: options.columns === undefined ? 0 : Math.max(0, options.columns - 2), ...(options.landing === true ? { landing: true } : {}) },
            { ...out, row: options.row, column: options.columns === undefined ? 1 : Math.max(0, options.columns - 1) },
        ],
    };
}

export function profilePickerScreen(options: PickerOptions): Screen {
    const main = el("div", "profile-picker-main");
    const managing = options.managing === true;
    main.append(el("h1", "profile-picker-title", translate(managing ? "profiles.edit.manage" : "profiles.headline")), el("p", "profile-account", options.accountName === undefined ? " " : translate("profiles.signedInAs", { name: isolated(options.accountName) })));
    const grid = el("div", "profile-grid");
    const columns = Math.min(6, options.profiles.length + 1);
    grid.style.gridTemplateColumns = `repeat(${columns}, 240px)`;
    if (options.profiles.length + 1 > columns) grid.classList.add("profile-grid-multirow");
    let lastTile: HTMLElement | undefined;
    const controls: Control[] = options.profiles.map((profile, index) => {
        const tile = button(`profile:${profile.id}`, "", () => options.choose(profile));
        tile.element.className = "profile-tile";
        const remembered = profile.id === options.rememberedId;
        // ProfileTile accessibilityValue on tvOS, with "Apple TV user" read as "TV user".
        const values = [managing ? translate("profiles.edit.title") : "", remembered ? translateTv("profiles.tile.pairedAppleTvUser") : "", profile.hasPin ? translate("profiles.pinProtected") : "", profile.isChild ? translate("profiles.kidsProfile") : ""].filter(value => value !== "");
        tile.element.setAttribute("aria-label", [isolated(profile.name), ...values].join(", "));
        const face = el("span", "profile-face");
        face.appendChild(profileAvatar(profile, options.baseUrl));
        if (managing || profile.hasPin) {
            const badge = el("span", managing ? "profile-edit-badge" : "profile-lock");
            badge.setAttribute("aria-hidden", "true");
            if (managing) badge.appendChild(navigationIcon("pencil"));
            face.appendChild(badge);
        }
        if (profile.isChild) face.appendChild(el("span", "profile-child", translate("profiles.kids")));
        tile.element.append(face, el("span", "profile-name", profile.name));
        if (remembered) tile.element.appendChild(el("span", "profile-remembered", translateTv("profiles.tile.appleTvUser")));
        grid.appendChild(tile.element);
        return { ...tile, row: Math.floor(index / columns), column: index % columns };
    });
    const add = button("add-profile", "", options.add);
    add.element.className = "profile-tile profile-add";
    add.element.setAttribute("aria-label", translate("profiles.add"));
    const plus = el("span", "profile-add-circle", "+");
    plus.setAttribute("aria-hidden", "true");
    add.element.append(plus, el("span", "profile-name", translate("profiles.add")));
    grid.appendChild(add.element);
    controls.push({ ...add, row: Math.floor(options.profiles.length / columns), column: options.profiles.length % columns });
    grid.addEventListener("focusin", event => {
        const target = event.target;
        if (target instanceof HTMLElement) lastTile = target.closest<HTMLButtonElement>(".profile-tile") ?? lastTile;
    });
    main.appendChild(grid);
    const row = Math.ceil((options.profiles.length + 1) / columns);
    const footer = profileFooter({
        row,
        columns,
        changeServer: options.changeServer,
        signOut: options.signOut,
        upTarget: () => lastTile,
    });
    if (options.profiles.length > 0) {
        const manage = button("manage-profiles", translate(managing ? "common.done" : "profiles.edit.manage"), options.manage);
        manage.element.prepend(navigationIcon(managing ? "checkmark" : "pencil"));
        footer.element.prepend(manage.element);
        controls.push({ ...manage, row, column: -1 });
    }
    controls.push(...footer.controls);
    return { name: "profiles", content: [main, footer.element], controls, focus: options.focus, back: options.back, translated: true };
}
