import type { Clock } from "../api/clock.ts";
import type { PlayerChapter } from "../contracts/v2/chapters.ts";
import { translate } from "../i18n/translate.ts";
import { artworkUrl } from "../ui/browseModel.ts";
import { thumbhashCanvas } from "../ui/heroBackdrop.ts";
import { centerInline } from "../ui/inlineAxis.ts";
import type { RemoteKey } from "../ui/keys.ts";
import { el } from "../ui/screen.ts";
import type { PlayerControls } from "./controller.ts";
import { episodeCard } from "./episodeRow.ts";
import { chapterTitle, currentChapter } from "./playerHUD.ts";
import { clockText } from "./playerText.ts";
import type { PlayingView } from "./playingView.ts";
import { createSeekTileRenderer } from "./seekThumbnailView.ts";

// TVPlayerCells.swift:88-144. Measure only the focused title, and animate its already drawn text.
function shelfName(): HTMLElement {
    const box = el("span", "shelf-name");
    box.append(document.createElement("span"));
    return box;
}

function rollName(button: HTMLElement): void {
    const name = button.querySelector<HTMLElement>(".shelf-name")!;
    const hidden = name.scrollHeight - name.clientHeight;
    name.classList.toggle("rolling", hidden > 2);
    if (hidden <= 2) return;
    const lines = hidden / parseFloat(getComputedStyle(name).lineHeight);
    name.style.setProperty("--roll-distance", -hidden + "px");
    name.style.setProperty("--roll-duration", Math.max(0.8, lines) + "s");
}

// Chromium 56 treats scrollIntoView(options) as scrollIntoView(true).
function focusCard(button: HTMLButtonElement): void {
    if (document.activeElement === button) return;
    button.focus({ preventScroll: true });
    centerInline(button.parentElement!, button);
    rollName(button);
}

function chapterCard(index: number, controls: PlayerControls, clock: Clock, baseUrl: string, jump: (seconds: number) => void) {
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
            const renderer = createSeekTileRenderer(crop, controls, clock, 300, 169, pictureLoaded, { source: "chapter" });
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

// TVPlayerShelf.swift:28-41,108-121 and TVPlayerCollection.swift:122-135,263-282.
// Keep the card while moving between rows. Leaving the controls forgets every place.
export function mountPlayerShelf(section: HTMLElement, controls: PlayerControls, clock: Clock, baseUrl: string, jump: (seconds: number) => void) {
    const shelf = el("div", "player-shelf");
    const heading = document.createElement("h2");
    const chapters = el("div", "shelf-strip");
    chapters.dir = "ltr";
    const episodes = el("div", "shelf-strip");
    shelf.append(heading, chapters, episodes);
    shelf.hidden = true;
    section.append(shelf);
    let opener: HTMLButtonElement | undefined;
    let waiting: HTMLButtonElement | undefined;
    const chapterCards: ReturnType<typeof chapterCard>[] = [];
    const episodeCards: ReturnType<typeof episodeCard>[] = [];
    let chapterIndex: number | undefined;
    let episodeIndex = 0;
    let items: readonly PlayerChapter[] | undefined;
    let current = -1;
    let kind: NonNullable<PlayingView["shelf"]>["kind"] | undefined;
    let row: "chapters" | "episodes" = "chapters";

    function close(): void {
        section.classList.remove("shelf-open");
        if (opener) for (const card of chapterCards) card.layout();
        opener = undefined;
        waiting = undefined;
    }

    function trim(cards: typeof chapterCards | typeof episodeCards, length: number): void {
        while (cards.length > length) {
            const card = cards.pop()!;
            card.destroy();
            card.button.remove();
        }
    }

    function reset(): void {
        close();
        shelf.hidden = true;
        trim(chapterCards, 0);
        trim(episodeCards, 0);
        items = undefined;
        kind = undefined;
        chapterIndex = undefined;
        episodeIndex = 0;
    }

    function show(next: typeof row, index = next === "chapters" ? chapterIndex ?? Math.max(0, current) : episodeIndex): void {
        const cards = next === "chapters" ? chapterCards : episodeCards;
        const card = cards[index];
        if (!card) return;
        row = next;
        if (opener) {
            if (row === "chapters") chapterIndex = index;
            else episodeIndex = index;
        }
        chapters.hidden = row !== "chapters";
        episodes.hidden = row !== "episodes";
        const label = translate(row === "chapters" ? "options.tabChapters"
            : kind === "episodes" ? "tv.player.nextEpisodes" : kind === "deck" ? "upNext.onDeck" : "upNext.heading");
        if (heading.textContent !== label) heading.textContent = label;
        shelf.hidden = false;
        section.classList.toggle("shelf-open", !!opener);
        if (opener) focusCard(card.button);
        // Start the visible cards and one screen around focus, even on engines without IntersectionObserver.
        for (const near of cards.slice(Math.max(0, index - 6), index + 7)) near.load();
    }

    function update(view: PlayingView): void {
        const ready = view.hud?.chapterState === "ready" ? view.hud.chapters : undefined;
        const playing = ready ? currentChapter(ready, view.positionSeconds) : -1;
        if (items !== ready || current !== playing) {
            if (!chapterCards.length && ready?.length) controls.renewChapterPictures();
            current = playing;
            items = ready;
            trim(chapterCards, items?.length ?? 0);
            items?.forEach((chapter, index) => {
                if (!chapterCards[index]) {
                    const card = chapterCard(index, controls, clock, baseUrl, jump);
                    chapterCards.push(card);
                    chapters.append(card.button);
                }
                chapterCards[index]!.update(chapter, index === current);
            });
            if (chapterIndex !== undefined) chapterIndex = chapterCards.length ? Math.min(chapterIndex, chapterCards.length - 1) : undefined;
        }
        const choices = view.shelf;
        kind = choices?.kind;
        trim(episodeCards, choices?.items.length ?? 0);
        choices?.items.forEach((item, index) => {
            if (!episodeCards[index]) {
                const card = episodeCard(index, shelfName(), controls, baseUrl);
                episodeCards.push(card);
                episodes.append(card.button);
            }
            const card = episodeCards[index]!;
            const titleChanged = card.update(item, kind === "deck", view.seasonNumber);
            if (titleChanged && document.activeElement === card.button) rollName(card.button);
        });
        episodeIndex = Math.min(episodeIndex, Math.max(0, episodeCards.length - 1));
        if (waiting && (chapterCards.length || episodeCards.length)) {
            if (document.activeElement === waiting) {
                opener = waiting;
                row = chapterCards.length ? "chapters" : "episodes";
            }
            waiting = undefined;
        }
        if (!chapterCards.length && !episodeCards.length) {
            if (opener) close();
            shelf.hidden = true;
            return;
        }
        // TVPlayerChrome.swift:6-22,78-92. Show the top of the first row below the buttons.
        if (!opener || !chapterCards.length || !episodeCards.length) row = chapterCards.length ? "chapters" : "episodes";
        show(row);
    }

    return {
        get open() { return opener !== undefined; },
        get selectTarget() {
            return row === "chapters" ? "chapter:" + items?.[chapterIndex ?? 0]?.seconds : "episode:" + episodeCards[episodeIndex]?.selectTarget;
        },
        update, reset, close,
        key(key: RemoteKey, transport: HTMLElement, pause: HTMLButtonElement): boolean {
            waiting = undefined;
            if (!opener) {
                const button = document.activeElement;
                if (key !== "down" || !(button instanceof HTMLButtonElement) || !transport.contains(button)) return false;
                if (chapterCards.length) controls.renewChapterPictures();
                controls.loadEpisodeRow();
                if (!chapterCards.length && !episodeCards.length) {
                    // A Shuffle only asks for its pick on Down. Open it on arrival unless focus moved on.
                    waiting = button;
                    return false;
                }
                opener = button;
                show(chapterCards.length ? "chapters" : "episodes");
            } else if (key === "down") {
                show("episodes");
            } else if (key === "up" && row === "episodes" && chapterCards.length) {
                show("chapters");
            } else if (key === "back" || key === "up") {
                (key === "back" || opener.hidden || !opener.isConnected ? pause : opener).focus();
                close();
            } else if (key === "left" || key === "right") {
                const delta = key === "left" ? -1 : 1;
                if (row === "chapters") show(row, (chapterIndex ?? 0) + delta);
                else show(row, episodeIndex + (section.dir === "rtl" ? -delta : delta));
            } else if (key === "enter") {
                const card = row === "chapters" ? chapterCards[chapterIndex ?? 0] : episodeCards[episodeIndex];
                card?.button.click();
            }
            return true;
        },
        relabel() { items = undefined; },
    };
}
