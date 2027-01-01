import type { Clock } from "../api/clock.ts";
import type { PlayerChapter } from "../contracts/v2/chapters.ts";
import { translate } from "../i18n/translate.ts";
import { artworkUrl } from "../ui/browseModel.ts";
import { thumbhashCanvas } from "../ui/heroBackdrop.ts";
import { centerInline } from "../ui/inlineAxis.ts";
import type { RemoteKey } from "../ui/keys.ts";
import { el } from "../ui/screen.ts";
import type { PlayerControls } from "./controller.ts";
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
    const strip = el("div", "shelf-strip");
    strip.dir = "ltr";
    shelf.append(heading, strip);
    shelf.hidden = true;
    section.append(shelf);
    let opener: HTMLButtonElement | undefined;
    let cards: ReturnType<typeof chapterCard>[] = [];
    let selected: number | undefined;
    let chapters: readonly PlayerChapter[] | undefined;
    let current = -1;

    function close(): void {
        section.classList.remove("shelf-open");
        if (opener) for (const card of cards) card.layout();
        opener = undefined;
    }

    function reset(): void {
        if (!cards.length) return;
        close();
        shelf.hidden = true;
        for (const card of cards) card.destroy();
        cards = [];
        chapters = undefined;
        selected = undefined;
        strip.replaceChildren();
    }

    function show(index: number): void {
        const card = cards[index];
        if (!card) return;
        selected = index;
        shelf.hidden = false;
        section.classList.add("shelf-open");
        focusCard(card.button);
        // Start the visible cards and one screen around focus, even on engines without IntersectionObserver.
        for (const near of cards.slice(Math.max(0, index - 6), index + 7)) near.load();
    }

    function update(view: PlayingView | undefined): void {
        const items = view?.hud?.chapters;
        if (!items?.length || view?.hud?.chapterState !== "ready") {
            reset();
            return;
        }
        const playing = currentChapter(items, view.positionSeconds);
        if (chapters === items && current === playing) return;
        if (!cards.length) controls.renewChapterPictures();
        current = playing;
        chapters = items;
        heading.textContent = translate("options.tabChapters");
        while (cards.length > items.length) {
            const card = cards.pop()!;
            card.destroy();
            card.button.remove();
        }
        items.forEach((chapter, index) => {
            if (!cards[index]) {
                const card = chapterCard(index, controls, clock, baseUrl, jump);
                cards.push(card);
                strip.append(card.button);
            }
            cards[index]!.update(chapter, index === current);
        });
        if (selected !== undefined) selected = Math.min(selected, cards.length - 1);
        if (opener && selected !== undefined) show(selected);
        else {
            // TVPlayerChrome.swift:6-22,78-92. The first 118 pixels are visible below the buttons.
            shelf.hidden = false;
            for (const card of cards.slice(0, 6)) card.load();
        }
    }

    return {
        get open() { return opener !== undefined; },
        get selectTarget() { return "chapter:" + chapters?.[selected ?? 0]?.seconds; },
        update, reset, close,
        key(key: RemoteKey, transport: HTMLElement, pause: HTMLButtonElement): boolean {
            if (!opener) {
                const button = document.activeElement;
                if (key !== "down" || !cards.length || !(button instanceof HTMLButtonElement) || !transport.contains(button)) return false;
                controls.renewChapterPictures();
                opener = button;
                show(selected ?? Math.max(0, current));
            } else if (key === "back" || key === "up") {
                (key === "back" || opener.hidden || !opener.isConnected ? pause : opener).focus();
                close();
            } else if (key === "left" || key === "right") {
                show((selected ?? 0) + (key === "left" ? -1 : 1));
            } else if (key === "enter") {
                cards[selected ?? 0]?.button.click();
            }
            return true;
        },
        relabel() { chapters = undefined; },
    };
}
