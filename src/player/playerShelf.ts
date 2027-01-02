import type { PlayerChapter } from "../contracts/v2/chapters.ts";
import { translate } from "../i18n/translate.ts";
import { artworkUrl } from "../ui/browseModel.ts";
import { thumbhashCanvas } from "../ui/heroBackdrop.ts";
import { centerInline } from "../ui/inlineAxis.ts";
import type { RemoteKey } from "../ui/keys.ts";
import { el } from "../ui/screen.ts";
import type { ChannelPresentation } from "./channelPresentation.ts";
import { mountChannelRows } from "./channelRows.ts";
import { shelfName, rollName } from "./shelfName.ts";
import { mountPlayerInfo } from "./playerInfo.ts";
import type { StatsRow } from "./playerHUD.ts";
import type { PlayerControls } from "./controller.ts";
import { episodeCard } from "./episodeRow.ts";
import { chapterTitle, currentChapter } from "./playerHUD.ts";
import { clockText } from "./playerText.ts";
import type { PlayingView } from "./playingView.ts";
import { createSeekTileRenderer } from "./seekThumbnailView.ts";

// Chromium 56 treats scrollIntoView(options) as scrollIntoView(true).
function focusCard(button: HTMLButtonElement): void {
    if (document.activeElement === button) return;
    button.focus({ preventScroll: true });
    centerInline(button.parentElement!, button);
    rollName(button);
}

function chapterCard(index: number, controls: PlayerControls, baseUrl: string, jump: (seconds: number) => void) {
    const button = el("button", "shelf-card shelf-chapter");
    button.type = "button";
    button.tabIndex = -1;
    button.dataset.focus = `shelf-chapter:${index}`;
    const picture = el("span", "shelf-picture");
    const crop = el("span", "shelf-crop");
    const time = el("span", "shelf-time");
    const title = shelfName();
    const caption = el("span", "shelf-caption");
    picture.append(crop);
    button.append(picture, time, title, caption);
    let item: PlayerChapter;
    let clear: (() => void) | undefined;
    let hasPicture = true;
    button.onclick = () => jump(item.seconds);

    // TVPlayerLibraryRows.swift:16-22. An image may change while browsing, but the card keeps its size.
    function layout(): void {
        button.classList.toggle("shelf-text", !hasPicture);
    }
    function pictureLoaded(loaded: boolean): void {
        hasPicture = loaded;
        if (!button.closest(".shelf-open")) layout();
    }

    function load(): void {
        if (clear) return;
        const url = artworkUrl(item.thumbnailUrl, baseUrl);
        const preview = (): void => {
            const renderer = createSeekTileRenderer(crop, controls, 300, 169, pictureLoaded, { source: "chapter" });
            clear = renderer.clear;
            renderer.request(item.seconds);
        };
        if (!url) return preview();
        const hash = thumbhashCanvas(item.thumbnailThumbhash, "shelf-hash");
        if (hash) crop.append(hash);
        const image = new Image();
        image.alt = "";
        image.referrerPolicy = "no-referrer";
        image.onload = () => {
            pictureLoaded(true);
            crop.replaceChildren(image);
        };
        image.onerror = preview;
        clear = () => {
            image.onerror = image.onload = null;
            image.removeAttribute("src");
            crop.replaceChildren();
        };
        image.src = url;
    }

    return {
        button, load, layout,
        update(chapter: PlayerChapter, current: boolean): void {
            if (item && (item.seconds !== chapter.seconds || item.thumbnailUrl !== chapter.thumbnailUrl || item.thumbnailThumbhash !== chapter.thumbnailThumbhash)) {
                clear?.();
                clear = undefined;
            }
            item = chapter;
            time.textContent = clockText(item.seconds);
            const name = chapterTitle(item, index);
            if (title.firstChild!.textContent !== name) {
                title.firstChild!.textContent = name;
                if (document.activeElement === button) rollName(button);
            }
            caption.textContent = current ? translate("player.chapters.a11yNowPlaying") : "";
            button.setAttribute("aria-current", String(current));
        },
        destroy() { clear?.(); },
    };
}

export interface ShelfRow {
    readonly element: HTMLElement;
    cards: readonly { button: HTMLButtonElement; load?(): void }[];
    label: string;
    start?: number;
}

type ShelfSource = { channel: ChannelPresentation; dismiss(): void } | {
    controls: PlayerControls; baseUrl: string; canSeek(): boolean; jump(seconds: number): void;
};

// TVPlayerShelf.swift:28-41,108-121 and TVPlayerCollection.swift:122-135,263-282.
// Keep the card while moving between rows. Leaving the controls forgets every place.
export function mountPlayerShelf(section: HTMLElement, source: ShelfSource) {
    const shelf = el("div", "player-shelf");
    const heading = document.createElement("h2");
    const peek = el("div", "shelf-peek");
    peek.setAttribute("aria-hidden", "true");
    const chapterCards: ReturnType<typeof chapterCard>[] = [];
    const episodeCards: ReturnType<typeof episodeCard>[] = [];
    const chapters: ShelfRow = { element: el("div", "shelf-strip"), cards: chapterCards, label: "" };
    chapters.element.dir = "ltr";
    const episodes: ShelfRow = { element: el("div", "shelf-strip"), cards: episodeCards, label: "" };
    const info = mountPlayerInfo(section, "channel" in source ? source.channel : undefined);
    const summary: ShelfRow = { element: info.button, cards: [info], label: "" };
    const channels = "channel" in source ? mountChannelRows(section, source.channel, source.dismiss, refresh) : undefined;
    const rows = channels ? [...channels.rows, summary] : [chapters, episodes, summary];
    shelf.append(heading, ...rows.map(row => row.element), peek);
    shelf.hidden = true;
    section.append(shelf);
    const places = new Map<ShelfRow, { index: number; id: string | undefined }>();
    let available: ShelfRow[] = [];
    let row: ShelfRow | undefined;
    let opener: HTMLButtonElement | undefined;
    let waiting: HTMLButtonElement | undefined;
    let items: readonly PlayerChapter[] | undefined;
    let current = -1;
    let centered: HTMLElement | undefined;

    function close(): void {
        section.classList.remove("shelf-open");
        if (opener) for (const card of chapterCards) card.layout();
        opener = waiting = undefined;
    }

    function trim(cards: typeof chapterCards | typeof episodeCards, length: number): void {
        while (cards.length > length) {
            const card = cards.pop()!;
            card.destroy();
            card.button.remove();
        }
    }

    function reset(): void {
        if (shelf.hidden && !waiting) return;
        close();
        info.reset();
        channels?.hide();
        shelf.hidden = true;
        trim(chapterCards, 0);
        trim(episodeCards, 0);
        items = row = centered = undefined;
        available = [];
        places.clear();
    }

    function show(next: ShelfRow | undefined, index?: number): void {
        if (!next) return;
        const { cards, label } = next;
        if (index === undefined) {
            const place = places.get(next);
            const remembered = place && cards.findIndex(card => card.button.dataset.focus === place.id);
            index = remembered !== undefined && remembered >= 0 ? remembered : Math.min(place?.index ?? next.start ?? 0, cards.length - 1);
        }
        const card = cards[index];
        if (!card) return;
        row = next;
        if (opener) places.set(row, { index, id: card.button.dataset.focus });
        for (const entry of rows) entry.element.hidden = entry !== row;
        if (heading.textContent !== label) heading.textContent = label;
        const below = opener && available[available.indexOf(row) + 1]?.label || "";
        if (peek.textContent !== below) peek.textContent = below;
        shelf.hidden = false;
        section.classList.toggle("shelf-open", !!opener);
        if (opener) {
            if (!info.open && !channels?.panel.open) focusCard(card.button);
            centered = undefined;
        } else if (row === chapters && centered !== card.button && row.element.clientWidth > 0) {
            // Before the row is entered, the chapter it opens at is already in the middle (TVPlayerCollection.swift:241-252). A menu hides the row, so it waits.
            centerInline(row.element, card.button);
            centered = card.button;
        }
        // Start the visible cards and one screen around focus, even on engines without IntersectionObserver.
        for (const near of cards.slice(Math.max(0, index - 6), index + 7)) near.load?.();
    }

    function updateLibrary(view: PlayingView): void {
        if ("channel" in source) return;
        const { controls, baseUrl, jump } = source;
        // A Watch Party guest who cannot seek still reads Info (TVPlayerControls.swift:588-590).
        const ready = source.canSeek() && view.hud?.chapterState === "ready" ? view.hud.chapters : undefined;
        const playing = ready ? currentChapter(ready, view.positionSeconds) : -1;
        if (items !== ready || current !== playing) {
            if (!chapterCards.length && ready?.length) controls.renewChapterPictures();
            current = playing;
            items = ready;
            trim(chapterCards, items?.length ?? 0);
            items?.forEach((chapter, index) => {
                if (!chapterCards[index]) {
                    const card = chapterCard(index, controls, baseUrl, jump);
                    chapterCards.push(card);
                    chapters.element.append(card.button);
                }
                chapterCards[index]!.update(chapter, index === current);
            });
            chapters.start = Math.max(0, current);
        }
        const choices = view.shelf;
        const kind = choices?.kind;
        trim(episodeCards, choices?.items.length ?? 0);
        choices?.items.forEach((item, index) => {
            if (!episodeCards[index]) {
                const card = episodeCard(index, shelfName(), controls, baseUrl);
                episodeCards.push(card);
                episodes.element.append(card.button);
            }
            const card = episodeCards[index]!;
            const titleChanged = card.update(item, kind === "deck", view.seasonNumber);
            if (titleChanged && document.activeElement === card.button) rollName(card.button);
        });
        chapters.label = translate("options.tabChapters");
        episodes.label = translate(kind === "episodes" ? "tv.player.nextEpisodes" : kind === "deck" ? "upNext.onDeck" : "upNext.heading");
    }

    function update(view?: PlayingView, live: readonly StatsRow[] = []): void {
        if (view) updateLibrary(view);
        info.update(view, live);
        summary.label = translate("options.tabInfo");
        channels?.update();
        refresh(!!view?.hud);
    }

    function refresh(hasInfo = true): void {
        available = rows.filter(entry => entry.cards.length && (entry !== summary || hasInfo || channels));
        if (waiting && available.length) {
            if (document.activeElement === waiting) opener = waiting;
            waiting = undefined;
        }
        if (!available.length) {
            if (opener) close();
            shelf.hidden = true;
            return;
        }
        show(opener && row && available.includes(row) ? row : available[0]);
    }

    return {
        get open() { return opener !== undefined; },
        get detailsOpen() { return info.open || !!channels?.panel.open; },
        get selectTarget() {
            const { index = 0, id } = (row && places.get(row)) ?? {};
            return row === chapters ? "chapter:" + items?.[index]?.seconds : row === episodes ? "episode:" + episodeCards[index]?.selectTarget : id ?? "";
        },
        update, reset, close,
        destroy() {
            reset();
            info.destroy();
            channels?.destroy();
            shelf.remove();
        },
        key(key: RemoteKey, transport: HTMLElement, pause: HTMLButtonElement): boolean {
            waiting = undefined;
            if (channels?.panel.open) {
                channels.panel.key(key);
            } else if (info.open) {
                info.key(key);
            } else if (!opener || !row) {
                const button = document.activeElement;
                if (key !== "down" || !(button instanceof HTMLButtonElement) || !transport.contains(button)) return false;
                if ("controls" in source) {
                    if (chapterCards.length) source.controls.renewChapterPictures();
                    source.controls.loadEpisodeRow();
                }
                if (!available.length) {
                    // A Shuffle only asks for its pick on Down. Open it on arrival unless focus moved on.
                    waiting = button;
                    return true;
                }
                opener = button;
                show(available[0]);
            } else if (key === "back" || (key === "up" && row === available[0])) {
                (key === "back" || opener.hidden || !opener.isConnected ? pause : opener).focus();
                close();
            } else if (key === "down" || key === "up") {
                show(available[available.indexOf(row) + (key === "down" ? 1 : -1)]);
            } else if (key === "left" || key === "right") {
                const delta = key === "left" ? -1 : 1;
                show(row, (places.get(row)?.index ?? 0) + (row !== chapters && section.dir === "rtl" ? -delta : delta));
            } else if (key === "enter") {
                row.cards[places.get(row)?.index ?? 0]?.button.click();
            }
            return true;
        },
        relabel() { items = undefined; },
    };
}
