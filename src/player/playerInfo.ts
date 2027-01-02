import { liveTV } from "../api/liveTVOperations.ts";
import { translate } from "../i18n/translate.ts";
import { scheduleTime } from "../ui/liveTVTime.ts";
import { episodeLine, programTitle } from "../ui/liveTVView.ts";
import { el } from "../ui/screen.ts";
import { displayName, stationProgram, timeRange, type ChannelPresentation } from "./channelPresentation.ts";
import { statsColumn } from "./hudPanes.ts";
import { statLabel, type StatsRow } from "./playerHUD.ts";
import { episodeTag, runtimeText } from "./playerText.ts";
import type { PlayingView } from "./playingView.ts";

export function mountPlayerInfo(section: HTMLElement, channel?: ChannelPresentation) {
    const button = el("button", "shelf-info");
    button.type = "button";
    button.tabIndex = -1;
    button.dataset.focus = "shelf-info";
    const overview = el("span", "shelf-overview");
    const time = el("span", "shelf-program-time");
    const hint = el("span", "shelf-info-hint");
    const summary = el("span", "shelf-summary");
    const facts = el("span", "shelf-facts");
    summary.append(overview, time, hint);
    button.append(summary, facts);

    const details = el("div", "shelf-details");
    details.tabIndex = -1;
    details.dataset.focus = "shelf-details";
    details.setAttribute("role", "dialog");
    details.setAttribute("aria-modal", "true");
    details.hidden = true;
    const title = el("h1", "");
    const lines = el("div", "shelf-lines");
    const full = el("p", "shelf-full-overview");
    const copy = el("div", "shelf-copy");
    copy.append(title, lines, full);
    details.append(copy);
    section.append(details);
    let read: AbortController | undefined;
    let reading: string | undefined;
    let broadcast: { readonly id: string; readonly description: string | undefined } | undefined;
    let lastFacts: string | undefined;
    let lastStats: string | undefined;
    let lastLines: string | undefined;
    let view: PlayingView | undefined;

    function describe(text: string): void {
        if (overview.textContent === text) return;
        overview.textContent = full.textContent = text;
    }

    function drawStats(): void {
        const stats = view?.hud?.stats;
        if (!stats || details.hidden) return;
        const sections = [
            [translate("player.hud.playback"), stats.playback],
            [translate("player.hud.stream"), stats.stream],
            [translate("player.stats.sectionEngine"), stats.engine],
        ] as const;
        const key = JSON.stringify(sections);
        if (lastStats === key) return;
        lastStats = key;
        details.replaceChildren(copy, statsColumn(sections));
    }

    function update(file: PlayingView | undefined, live: readonly StatsRow[]): void {
        view = file;
        const item = channel?.schedule.item(channel.station.id);
        const slot = channel && stationProgram(channel);
        const program = slot?.listing === "none" ? undefined : slot;
        const current = item?.now?.program.id === program?.id ? item?.now : undefined;
        const range = channel && program ? timeRange(program, channel.schedule.timezone) : "";
        const metadata = file?.hud?.metadata;
        const tag = file ? episodeTag(file.seasonNumber, file.episodeNumber, file.episodeLabels, file.airDate) : undefined;
        const name = channel && displayName(channel.station);
        const heading = file?.title ?? (current && programTitle(current)) ?? program?.title ?? name ?? "";
        if (title.textContent !== heading) title.textContent = heading;
        const byline = file ? [metadata?.seriesTitle ?? file.seriesTitle, tag].filter(Boolean).join(" · ")
            : program && episodeLine(program.seasonNumber, program.episodeNumber, program.subtitle, "expanded");
        const labels = [byline, [metadata?.year, runtimeText(file?.durationSeconds)].filter(Boolean).join(" · "),
            [name, range].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
        if (lastLines !== labels) lines.textContent = lastLines = labels;
        if (time.textContent !== range) time.textContent = range;
        const prompt = translate("player.info.selectForDetails");
        if (hint.textContent !== prompt) hint.textContent = prompt;
        details.setAttribute("aria-label", translate("player.hud.infoDetails"));

        const rows = (file?.hud?.stats.nowPlaying ?? live).map(row => [statLabel(row.label), row.value] as const);
        const next = item?.next;
        if (channel && next && next.program.id !== program?.id && next.program.listing !== "none") {
            rows.push([translate("tv.player.nextLabel"), programTitle(next) + ", " + scheduleTime(next.program.startAt, channel.schedule.timezone, false)]);
        }
        const key = JSON.stringify(rows);
        if (lastFacts !== key) {
            lastFacts = key;
            facts.replaceChildren(...rows.map(([label, value]) => {
                const fact = el("span", "shelf-fact");
                fact.append(el("span", "", label), el("bdi", "", value));
                return fact;
            }));
        }
        drawStats();
        const id = channel?.station.mode === "live" ? program?.id : undefined;
        if (id && reading === id) return;
        read?.abort();
        read = undefined;
        reading = id;
        describe(file?.hud?.overview || program?.description || current?.summary?.overview || "");
        if (channel && id && broadcast?.id === id) {
            if (broadcast.description) describe(broadcast.description);
        } else if (channel && id && !program?.description) {
            read = new AbortController();
            const { signal } = read;
            void channel.session.call({ ...liveTV.program(id, channel.station.id), profileScoped: true, signal }).then(answer => {
                if (signal.aborted) return;
                broadcast = { id, description: answer.description };
                if (answer.description) describe(answer.description);
            }, () => { /* Keep the summary if the full broadcast description is unavailable. */ });
        }
    }

    function close(): void {
        details.hidden = true;
        section.classList.remove("shelf-reading");
    }

    button.onclick = () => {
        details.hidden = false;
        drawStats();
        section.classList.add("shelf-reading");
        details.scrollTop = 0;
        details.focus();
    };

    return {
        button, update,
        get open() { return !details.hidden; },
        key(key: string) {
            if (key === "back" || key === "enter") {
                close();
                button.focus();
            } else if (key === "up" || key === "down") {
                details.scrollTop += (key === "up" ? -1 : 1) * (details.clientHeight - 120);
            }
        },
        reset() {
            read?.abort();
            read = undefined;
            reading = undefined;
            view = undefined;
            close();
        },
        destroy() { details.remove(); },
    };
}
