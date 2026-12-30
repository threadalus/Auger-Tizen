import { applyScreenDirection } from "../i18n/direction.ts";
import { translate } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import { clockTime } from "../ui/browseModel.ts";
import { remoteKey } from "../ui/keys.ts";
import { el } from "../ui/screen.ts";
import { LivePlayer } from "./liveTV.ts";
import { speedRetest } from "./speedRetest.ts";
import type { PlayerPlatform } from "./startPlayback.ts";

export function mountLiveTest(root: HTMLElement, session: NativeSession, platform: PlayerPlatform, back: () => void): () => void {
    const section = el("section", "player live-test");
    applyScreenDirection(section);
    section.setAttribute("aria-label", translate("tv.title"));
    const surface = el("object", "player-video");
    surface.type = "application/avplayer";
    surface.setAttribute("aria-hidden", "true");
    const panel = el("div", "player-overlay");
    const statusText = el("h1", "player-title");
    const media = el("div", "settings-info-row");
    const counts = el("div", "settings-info-row");
    panel.append(statusText, media, counts);
    section.append(surface, panel);
    section.tabIndex = -1;
    root.append(section);
    section.focus();

    let showStats = false;
    let timer: number | undefined;
    const player = new LivePlayer(session, platform, render);
    function render(): void {
        window.clearTimeout(timer);
        const { state, stats } = player;
        panel.hidden = state.phase === "playing" && state.mode === "playing" && !showStats;
        if (panel.hidden) return;
        if (state.phase === "playing") {
            statusText.textContent = translate(state.mode === "waiting" ? "tv.player.tuning"
                : state.mode === "playing" ? "player.stats.phasePlaying"
                : state.mode === "buffering" ? "player.stats.phaseRebuffering" : "player.stats.phasePaused");
            if (state.mode === "playing") timer = window.setTimeout(render, 1000);
        } else statusText.textContent = "message" in state ? translate(state.message) : "";
        const f = stats.format;
        const resolution = f?.width && f.height ? `${f.width}×${f.height}` : "—";
        media.textContent = `${translate("player.hud.video")} ${f?.video || "—"} · ${resolution} · ${translate("player.hud.audio")} ${f?.audio || "—"}`;
        counts.textContent = `${translate("catalog.sort.duration")} ${clockTime(stats.playedMs / 1000)} · ${translate("player.stats.phaseRebuffering")} ${stats.buffering}`;
    }
    const onKey = (event: KeyboardEvent): void => {
        const key = remoteKey(event);
        if (key === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        const state = player.state;
        if (key === "back" || key === "stop") {
            if (state.phase === "ended" || state.phase === "refused") back();
            else player.stop();
        } else if (key === "down") {
            showStats = !showStats;
            render();
        } else if (state.phase === "playing") {
            if (key === "play_pause" || key === "enter") player.pause(state.mode === "playing" || state.mode === "buffering" || state.mode === "waiting");
            else if (key === "play" || key === "pause") player.pause(key === "pause");
        }
    };
    const onVisibility = (): void => { if (document.hidden) player.stop(); };
    section.addEventListener("keydown", onKey);
    document.addEventListener("visibilitychange", onVisibility);
    speedRetest.media(player, true);
    player.start();
    return () => {
        speedRetest.media(player, false);
        document.removeEventListener("visibilitychange", onVisibility);
        player.stop();
        window.clearTimeout(timer);
        section.remove();
    };
}
