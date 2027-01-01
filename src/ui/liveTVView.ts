import type { LiveTVChannel, LiveTVOnNowItem, LiveTVOnNowProgram, LiveTVProgram, ProgramKind } from "../contracts/v2/liveTV.ts";
import { isolated } from "../i18n/direction.ts";
import { scheduleTime, type ScheduleZone } from "./liveTVTime.ts";
import { integerText } from "../i18n/numbers.ts";
import { translate, type MessageKey } from "../i18n/translate.ts";
import type { FocusItem } from "./browseFocus.ts";
import { actionButton, artwork } from "./browseViews.ts";
import { runtimeText } from "./cardPresentation.ts";
import { episodeCode } from "./episodeLabel.ts";
import { menuIcon } from "./navigationIcon.ts";
import { el } from "./screen.ts";

// LiveTVChannelTile: server values are palette names. Never apply a raw style from the lineup.
const palette = new Map<string, [string, string]>([
    ["red", ["#dc2626", "#f87171"]], ["orange", ["#c2410c", "#fb923c"]], ["amber", ["#b45309", "#fbbf24"]],
    ["green", ["#15803d", "#4ade80"]], ["teal", ["#0f766e", "#2dd4bf"]], ["cyan", ["#0e7490", "#22d3ee"]],
    ["blue", ["#2563eb", "#60a5fa"]], ["indigo", ["#4f46e5", "#818cf8"]], ["purple", ["#7e22ce", "#c084fc"]],
    ["pink", ["#be185d", "#f472b6"]], ["slate", ["#475569", "#94a3b8"]],
]);

const kinds = {
    movie: ["web.tv.kind.movie", "purple"],
    series: ["web.tv.kind.series", "blue"],
    sports: ["web.tv.kind.sports", "green"],
    news: ["web.tv.kind.news", "amber"],
    kids: ["web.tv.kind.kids", "pink"],
    music: ["web.tv.kind.music", "red"],
    documentary: ["web.tv.kind.documentary", "teal"],
    shopping: ["web.tv.kind.shopping", "slate"],
} as const satisfies Record<ProgramKind, [MessageKey, string]>;

export function kindName(kind: ProgramKind): string { return translate(kinds[kind][0]); }

export function kindLabel(kind: ProgramKind): HTMLElement {
    const label = el("span", "program-kind", kindName(kind));
    label.style.setProperty("--kind-color", palette.get(kinds[kind][1])![1]);
    return label;
}

export function guideTint(kind: ProgramKind | undefined, channelColor: string | undefined, airing: boolean): string | undefined {
    const accent = palette.get(kind ? kinds[kind][1] : channelColor ?? "")?.[1];
    if (!accent) return;
    const rgb = parseInt(accent.slice(1), 16);
    return "rgba(" + [rgb >> 16, (rgb >> 8) & 255, rgb & 255, airing ? 0.4 : 0.17].join(",") + ")";
}

export function stationInitials(channel: LiveTVChannel): string {
    const words = channel.name.match(/[\p{L}\p{N}]+/gu);
    if (!words?.length) return channel.number ?? "";
    const first = Array.from(words[0]!);
    return (words[1] ? first[0]! + Array.from(words[1])[0]! : first.slice(0, 2).join("")).toUpperCase();
}

export function stationLogo(channel: LiveTVChannel, base: string, host: HTMLElement): HTMLElement {
    const colors = palette.get(channel.color ?? "");
    if (colors) host.style.setProperty("--station-tint", colors[1]);
    const initials = el("span", "station-initials", stationInitials(channel));
    const logo = artwork("live-tv-logo", channel.logoUrl, base, initials);
    if (logo.querySelector("img")) logo.append(initials);
    logo.style.backgroundColor = colors?.[0] ?? "#2a2d34";
    if (channel.logoTone === "dark") logo.classList.add("dark-logo");
    if (!colors || ["indigo", "purple", "slate"].includes(channel.color ?? "")) logo.classList.add("outlined");
    return logo;
}

export function programMark(program: LiveTVProgram | undefined, onNow = true) {
    return onNow && program?.isLive ? "tv.program.live" : program?.isPremiere ? "tv.program.premiere" : program?.isNew ? "tv.onNow.new" : undefined;
}

export function markedHeading(className: string, title: string, program: LiveTVProgram | undefined): HTMLElement {
    const line = el("span", "live-tv-heading-row");
    line.append(el("bdi", className, title));
    const mark = programMark(program);
    if (mark) line.append(el("span", program?.isLive ? "live-tv-mark broadcast" : "live-tv-mark", translate(mark)));
    return line;
}

export function programTitle(slot: LiveTVOnNowProgram): string {
    return slot.summary?.seriesTitle || slot.summary?.title || slot.program.title;
}

export function episodeLine(season: number | undefined, episode: number | undefined, subtitle: string | undefined,
    style: "compact" | "expanded"): string | undefined {
    if (season === undefined || episode === undefined) return subtitle;
    const code = style === "expanded" ? episodeCode(season, episode, "caption")
        : translate("home.seasonEpisode", { season: integerText(season), episode: integerText(episode) });
    return subtitle ? code + " · " + subtitle : code;
}

export function facts({ program, summary }: LiveTVOnNowProgram, style: "compact" | "expanded" = "compact"): string {
    const season = summary?.seasonNumber ?? program.seasonNumber;
    const episode = summary?.episodeNumber ?? program.episodeNumber;
    const year = summary?.year ?? program.year;
    const kind = style === "expanded" ? program.kind : undefined;
    const genres = summary?.genres ?? program.categories;
    const labels = kind ? [kind, kindName(kind).toLowerCase()] : [];
    const parts = summary?.type === "episode" || season !== undefined || episode !== undefined
        ? [episodeLine(season, episode, summary?.seriesTitle ? summary.title : program.subtitle, style)]
        : [program.subtitle, ...genres.filter(genre => !labels.includes(genre.toLowerCase())).slice(0, 2), year ? integerText(year) : undefined];
    const runtime = style === "expanded" ? runtimeText(summary?.runtimeMinutes) : undefined;
    return [...parts, summary?.contentRating || program.rating, runtime].filter(Boolean).join(" · ");
}

export function updateClock(program: LiveTVProgram, time: number, progress: HTMLElement, badge: HTMLElement | undefined): void {
    progress.style.width = Math.min(100, (time - program.startAt) * 100 / (program.endAt - program.startAt)) + "%";
    const left = runtimeText(Math.ceil((program.endAt - time) / 60000));
    if (badge && left) badge.textContent = translate("tv.progress.timeLeft", { time: left });
}

// LiveTVOnNowTile: one focus stop for the entire card, including the play symbol.
export function tile({ channel, now, next }: LiveTVOnNowItem, time: number, zone: ScheduleZone, base: string, select: () => void): FocusItem & { tick?: (instant: number) => void } {
    const item = { ...actionButton("channel:" + channel.id, "", select), play: select };
    const card = item.element;
    card.className = "live-tv-card";
    card.dataset.channel = channel.id;
    const unlisted = now?.program.listing === "none";
    const slot = unlisted ? undefined : now;
    const summary = slot?.summary;
    const source = summary?.backdropUrl || summary?.posterUrl || slot?.program.imageUrl;
    const picture = artwork("live-tv-picture", source || channel.logoUrl, base, channel.callsign || channel.name);
    if (!summary?.backdropUrl && (summary?.posterUrl || !source)) picture.classList.add("contain");
    const program = slot?.program;
    const badge = el("span", "live-tv-badge");
    if (channel.unplayable) {
        card.classList.add("unplayable");
        badge.textContent = translate("tv.live.unplayable");
    } else if (!now) badge.textContent = translate("tv.onNow.offAir");
    if (program || badge.textContent) picture.append(badge);
    if (channel.favorite) {
        const star = el("span", "live-tv-star");
        star.setAttribute("aria-label", translate("tv.guide.favorites"));
        picture.append(star);
    }
    if (now) {
        const play = el("span", "live-tv-play");
        play.append(menuIcon("play"));
        picture.append(play);
    }
    let tick: ((instant: number) => void) | undefined;
    if (program) {
        const track = el("span", "live-tv-track");
        const progress = el("span", "live-tv-progress");
        let minutesLeft: number | undefined;
        tick = instant => {
            // Intersection changes can fire for every move. Only a minute
            // boundary changes the visible badge or its progress bar.
            const minutes = Math.ceil((program.endAt - instant) / 60000);
            if (minutes === minutesLeft) return;
            minutesLeft = minutes;
            updateClock(program, instant, progress, channel.unplayable ? undefined : badge);
        };
        tick(time);
        track.append(progress);
        picture.append(track);
    }
    const name = el("span", "live-tv-name");
    name.append(stationLogo(channel, base, card));
    if (channel.number) name.append(el("bdi", "live-tv-number", channel.number));
    name.append(el("bdi", "live-tv-station", channel.name));
    const heading = unlisted ? translate("tv.guide.noListings") : !slot ? translate("tv.onNow.reason.noProgram")
        : programTitle(slot) === channel.name ? translate("tv.player.live") : programTitle(slot);
    card.append(picture, name, markedHeading("live-tv-heading", heading, program));
    const info = slot && facts(slot);
    if (info) card.append(el("bdi", "live-tv-facts", info));
    if (!unlisted && next && programTitle(next) !== channel.name) {
        const at = scheduleTime(next.program.startAt, zone);
        card.append(el("span", "live-tv-facts live-tv-next", translate("tv.onNow.next", { time: at, title: isolated(programTitle(next)) })));
    }
    return tick ? { ...item, tick } : item;
}
