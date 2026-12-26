import type { LiveTVOnNowItem, LiveTVOnNowProgram } from "../contracts/v2/liveTV.ts";
import { isolated } from "../i18n/direction.ts";
import { shortTime } from "../i18n/format.ts";
import { integerText } from "../i18n/numbers.ts";
import { translate } from "../i18n/translate.ts";
import type { ChannelRequest } from "../player/channelPlayer.ts";
import type { FocusItem, View } from "./browseFocus.ts";
import { actionButton, artwork } from "./browseViews.ts";
import { runtimeText } from "./cardPresentation.ts";
import type { OnNow } from "./liveTVOnNow.ts";
import { menuIcon } from "./navigationIcon.ts";
import { el } from "./screen.ts";

function title(slot: LiveTVOnNowProgram): string {
    return slot.summary?.seriesTitle || slot.summary?.title || slot.program.title;
}

function facts({ program, summary }: LiveTVOnNowProgram): string {
    const season = summary?.seasonNumber ?? program.seasonNumber;
    const episode = summary?.episodeNumber ?? program.episodeNumber;
    const year = summary?.year ?? program.year;
    const parts = summary?.type === "episode" || season !== undefined || episode !== undefined
        ? [season !== undefined && episode !== undefined ? translate("home.seasonEpisode", { season: integerText(season), episode: integerText(episode) }) : undefined,
            summary?.seriesTitle ? summary.title : program.subtitle]
        : [program.subtitle, ...(summary?.genres ?? program.categories).slice(0, 2), year ? integerText(year) : undefined];
    return [...parts, summary?.contentRating || program.rating].filter(Boolean).join(" · ");
}

// LiveTVOnNowTile: one focus stop for the entire card, including the play symbol.
function tile({ channel, now, next }: LiveTVOnNowItem, time: number, zone: string | undefined, base: string, select: () => void): FocusItem {
    const item = { ...actionButton("channel:" + channel.id, "", select), play: select };
    const card = item.element;
    card.className = "live-tv-card";
    card.dataset.channel = channel.id;
    const unlisted = now?.program.listing === "none";
    const slot = unlisted ? undefined : now;
    const summary = slot?.summary;
    const source = summary?.backdropUrl || summary?.posterUrl || slot?.program.imageUrl;
    const fallback = channel.callsign || channel.name.slice(0, 2);
    const picture = artwork("live-tv-picture", source || channel.logoUrl, base, channel.callsign || channel.name);
    if (!summary?.backdropUrl && (summary?.posterUrl || !source)) picture.classList.add("contain");
    const program = slot?.program;
    const left = program && runtimeText(Math.ceil((program.endAt - time) / 60000));
    const badge = channel.unplayable ? translate("tv.live.unplayable") : left ? translate("tv.progress.timeLeft", { time: left })
        : !now ? translate("tv.onNow.offAir") : undefined;
    if (channel.unplayable) card.classList.add("unplayable");
    if (badge) picture.append(el("span", "live-tv-badge", badge));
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
    if (program) {
        const track = el("span", "live-tv-track");
        const progress = el("span", "live-tv-progress");
        progress.style.width = (time - program.startAt) * 100 / (program.endAt - program.startAt) + "%";
        track.append(progress);
        picture.append(track);
    }
    const name = el("span", "live-tv-name");
    name.append(artwork("live-tv-logo", channel.logoUrl, base, fallback), el("bdi", "", [channel.number, channel.name].filter(Boolean).join(" ")));
    const heading = unlisted ? translate("tv.guide.noListings") : !slot ? translate("tv.onNow.reason.noProgram")
        : title(slot) === channel.name ? translate("tv.player.live") : title(slot);
    card.append(picture, name, el("bdi", "live-tv-heading", heading));
    const info = slot && facts(slot);
    if (info) card.append(el("bdi", "live-tv-facts", info));
    if (!unlisted && next && title(next) !== channel.name) {
        const start = new Date(next.program.startAt);
        let at: string;
        try { at = shortTime(start, zone); } catch { at = shortTime(start); }
        card.append(el("span", "live-tv-facts", translate("tv.onNow.next", { time: at, title: isolated(title(next)) })));
    }
    return item;
}

export function liveTVView(store: OnNow, base: string, play: ((request: ChannelRequest) => void) | undefined): View {
    const rows = store.rows;
    const tab = { zone: "nav", key: "live" };
    if (!rows.length) {
        const empty = el("div", "live-tv-state");
        empty.setAttribute("role", "status");
        const retry = store.failed ? actionButton("retry", translate("common.retry"), () => { void store.refresh(); }) : undefined;
        empty.append(el("h1", "", translate(retry ? "tv.onNow.loadFailed" : store.loaded ? "tv.guide.empty.title" : "tv.onNow.loading")));
        if (retry) empty.append(retry.element);
        else if (store.loaded) empty.append(el("p", "", translate("tv.guide.empty.body")));
        return { name: "live:state", content: [empty], back: undefined,
            focus: retry ? { zone: "actions", key: retry.key } : tab,
            zones: retry ? [{ id: "actions", layout: "row", items: [retry] }] : [] };
    }
    const grid = el("div", "live-tv-grid");
    const time = store.now;
    const items = rows.map(row => tile(row, time, store.timezone, base, () => play?.({ channel: row.channel, lineup: rows.map(item => item.channel) })));
    const cards = items.map(item => item.element);
    grid.append(...cards);
    return {
        name: "live:onNow", content: [el("h1", "live-tv-title", translate("tv.view.onNow")), grid],
        zones: [{ id: "channels", layout: "grid", columns: 4, items }],
        focus: { zone: "channels", key: items[0]!.key }, back: undefined,
        afterPlace: () => store.observe(cards),
    };
}
