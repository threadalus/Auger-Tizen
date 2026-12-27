import { decodeChannelFile, type ChannelFile, decodeLiveCapabilities, decodeLivePage, decodeLiveSession, decodeLiveTVChannelPage, decodeLiveTVOnNowPage, decodeLiveTVTune, liveAvailable, type LivePage, type LiveSession, type LiveTVCapabilities, type LiveTVChannelPage, type LiveTVMode, type LiveTVOnNowPage, type LiveTVTune } from "../contracts/v2/liveTV.ts";
import type { RequestSpec } from "./http.ts";

function tvQuery(params: Record<string, string | number | boolean | undefined>): string {
    const parts = Object.entries(params).filter(([, value]) => value !== undefined).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

// The player owns start replays and heartbeat timing. Transport retries could replay a final 503 refusal.
export const liveTV = {
    channelFile: (id: string, file: string, audio: string | undefined): RequestSpec<ChannelFile> => ({
        method: "GET", path: `/watch/${encodeURIComponent(id)}?file_id=${encodeURIComponent(file)}`, retry: "safe",
        decode: value => decodeChannelFile(value, id, file, audio),
    }),
    capabilities: (): RequestSpec<boolean> => ({ method: "GET", path: "/tv/capabilities", retry: "safe", decode: liveAvailable }),
    capabilityDetails: (): RequestSpec<LiveTVCapabilities> => ({ method: "GET", path: "/tv/capabilities", retry: "safe", decode: decodeLiveCapabilities }),
    channels: (cursor?: string): RequestSpec<LivePage> => ({
        method: "GET", path: `/tv/channels?mode=live${cursor === undefined ? "" : "&cursor=" + encodeURIComponent(cursor)}`,
        retry: "safe", decode: decodeLivePage,
    }),
    channelList: (mode?: LiveTVMode, cursor?: string): RequestSpec<LiveTVChannelPage> => ({
        method: "GET", path: `/tv/channels${tvQuery({ mode, cursor })}`,
        retry: "safe", decode: decodeLiveTVChannelPage,
    }),
    onNow: (cursor?: string): RequestSpec<LiveTVOnNowPage> => ({
        method: "GET", path: `/tv/on-now${tvQuery({ limit: 100, cursor })}`,
        retry: "safe", decode: decodeLiveTVOnNowPage,
    }),
    watched: (channelId: string): RequestSpec<LiveTVOnNowPage> => ({
        method: "GET", path: `/tv/on-now${tvQuery({ channel_id: channelId, upcoming: 5 })}`,
        retry: "safe", decode: decodeLiveTVOnNowPage,
    }),
    tune: (channel: string): RequestSpec<LiveTVTune> => ({
        method: "POST", path: `/tv/channels/${encodeURIComponent(channel)}/tune`, retry: "safe", replayAfterRefresh: true, decode: value => decodeLiveTVTune(value, channel),
    }),
    start: (channel: string, installation: string, player: string, attempt: string): RequestSpec<LiveSession> => ({
        method: "POST", path: `/tv/channels/${encodeURIComponent(channel)}/session`, retry: "never", replayAfterRefresh: true,
        body: { installation_id: installation, player_instance_id: player, attempt_id: attempt, client_capabilities: {} },
        decode: decodeLiveSession,
    }),
    read: (id: string): RequestSpec<LiveSession> => ({
        method: "GET", path: `/tv/sessions/${encodeURIComponent(id)}`, retry: "never", timeoutMs: 10000, decode: decodeLiveSession,
    }),
    heartbeat: (id: string, paused: boolean): RequestSpec<LiveSession> => ({
        method: "POST", path: `/tv/sessions/${encodeURIComponent(id)}/heartbeat`, retry: "never", replayAfterRefresh: true, timeoutMs: 10000,
        body: { is_paused: paused }, decode: decodeLiveSession,
    }),
    stop: (id: string): RequestSpec<undefined> => ({
        method: "DELETE", path: `/tv/sessions/${encodeURIComponent(id)}`, retry: "safe", replayAfterRefresh: true, decode: () => undefined,
    }),
};
