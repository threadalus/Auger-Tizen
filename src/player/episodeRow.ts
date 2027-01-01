// TVPlayerLibraryRows.swift:116-173,181-231 and TVPlayerCells.swift:401-474, silo-apple 9cf66a72.
import { durationText } from "../i18n/duration.ts";
import { textLanguage, translate } from "../i18n/translate.ts";
import { artworkUrl } from "../ui/browseModel.ts";
import { airDateLabel, episodeCode } from "../ui/episodeLabel.ts";
import { thumbhashCanvas } from "../ui/heroBackdrop.ts";
import { el } from "../ui/screen.ts";
import type { PlayerControls, PlayRequest } from "./controller.ts";
import { playIcon } from "./playerIcons.ts";
import type { PlayingView } from "./playingView.ts";

function mark(item: PlayRequest, season: number | undefined): string {
    const { seasonNumber, episodeNumber, episodeNumberEnd } = item;
    if (seasonNumber === undefined || !episodeNumber) return "";
    const date = airDateLabel(item.episodeLabels, item.airDate);
    if (date) return date;
    if (episodeNumberEnd && episodeNumberEnd > episodeNumber) return episodeCode(seasonNumber, episodeNumber, "dotted", episodeNumberEnd);
    return seasonNumber === season ? translate("calendar.episodeShort", { episode: String(episodeNumber) }) : episodeCode(seasonNumber, episodeNumber, "spaced");
}

export function returnName(item: PlayRequest, playing: PlayingView): string {
    if (item.seriesId && item.seriesId === playing.seriesId) {
        const code = mark(item, playing.seasonNumber);
        if (code) return code;
    }
    const title = item.seriesTitle ?? item.title;
    const letters = Array.from(title);
    return letters.length > 18 ? letters.slice(0, 17).join("").trimEnd() + "…" : title;
}

export function episodeCard(index: number, title: HTMLElement, controls: PlayerControls, baseUrl: string) {
    const button = el("button", "shelf-card shelf-episode");
    button.type = "button";
    button.tabIndex = -1;
    button.dataset.focus = "shelf-episode:" + index;
    const picture = el("span", "shelf-crop");
    const info = el("span", "shelf-episode-info");
    const code = el("span", "shelf-code");
    const runtime = el("span", "shelf-runtime");
    info.innerHTML = playIcon();
    info.append(code, runtime);
    button.append(picture, info, title);
    let item: PlayRequest;
    let loaded = false;
    let labelKey = "";
    let image: HTMLImageElement | undefined;
    button.onclick = () => controls.playNext(item);

    function destroy(): void {
        if (image) {
            image.onload = null;
            image.removeAttribute("src");
        }
        image = undefined;
        picture.replaceChildren();
        loaded = false;
    }

    return {
        button, destroy,
        get selectTarget() { return JSON.stringify([item.contentId, item.fileId]); },
        update(next: PlayRequest, deck: boolean, season: number | undefined): boolean {
            if (item && (item.backdropUrl !== next.backdropUrl || item.hideBackdrop !== next.hideBackdrop || item.backdropThumbhash !== next.backdropThumbhash)) destroy();
            item = next;
            const text = deck ? item.seriesTitle ?? item.title : item.title;
            const key = [textLanguage(), item.contentId, text, season, deck, item.runtimeMinutes, item.durationSeconds].join("|");
            if (labelKey === key) return false;
            labelKey = key;
            code.textContent = mark(item, deck ? undefined : season);
            const minutes = item.runtimeMinutes ?? Math.floor((item.durationSeconds ?? 0) / 60);
            runtime.textContent = minutes > 0 ? durationText(minutes, false) : "";
            if (title.firstChild!.textContent === text) return false;
            title.firstChild!.textContent = text;
            return true;
        },
        load(): void {
            if (loaded) return;
            loaded = true;
            const hash = thumbhashCanvas(item.backdropThumbhash, "shelf-hash");
            if (hash) picture.append(hash);
            // A hidden still never enters an image element, even while the blur is loading.
            const url = !item.hideBackdrop && artworkUrl(item.backdropUrl, baseUrl);
            if (!url) return;
            image = new Image();
            image.alt = "";
            image.referrerPolicy = "no-referrer";
            const still = image;
            image.onload = () => { if (still === image) picture.replaceChildren(still); };
            image.src = url;
        },
    };
}
