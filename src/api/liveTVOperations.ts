import { decodeCollections, decodeGroups, decodeGuidePage, decodeProgram, type GuidePage, type ProgramKind, type LiveTVProgram, decodeChannelFile, type ChannelFile, decodeLiveCapabilities, decodeLivePage, decodeLiveSession, decodeLiveTVChannelPage, decodeLiveTVOnNowPage, decodeLiveTVTune, liveAvailable, type LiveHevc, type LivePage, type LiveSession, type LiveTVCapabilities, type LiveTVChannelPage, type LiveTVMode, type LiveTVOnNowPage, type LiveTVTune } from "../contracts/v2/liveTV.ts";
import type { RequestSpec } from "./http.ts";
import { object, WireError } from "../contracts/v2/wire.ts";
import { decodeWatchDetail, type WatchDetail } from "../contracts/v2/catalog.ts";

function tvQuery(params: Record<string, string | number | boolean | undefined>): string {
    const parts = Object.entries(params).filter(([, value]) => value !== undefined).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

export interface TVListing {
    readonly q?: string;
    readonly group?: string;
    readonly collection_id?: string;
    readonly favorites_only?: true;
    readonly program_kind?: ProgramKind;
}

// A kind always carries a search revision. A text search can supply one too,
// so also check what is on air. A shifted Guide window need not contain now.
function checkKind(page: GuidePage | LiveTVOnNowPage, kind: ProgramKind | undefined): void {
    if (!kind || (page.searchPartial && !page.items.length)) return;
    if (!page.searchRevision) throw new WireError("search_revision", "a filtered TV listing");
    for (const row of page.items) {
        if ("cells" in row) {
            const current = row.cells.find(cell => cell.start <= page.serverTime && page.serverTime < cell.end);
            if (!current || current.count || current.program?.kind === kind) continue;
        } else if (row.now?.program.kind === kind) continue;
        throw new WireError("program.kind", "the requested programme type");
    }
}

export interface GuidePosition {
    limit: number;
    cursor?: string | undefined;
    offset?: number | undefined;
    around?: string | undefined;
}

export interface PreparedChannelFile {
    readonly detail: WatchDetail | undefined;
    file(id: string, audio: string | undefined): ChannelFile | undefined;
}

// The player owns start replays and heartbeat timing. Transport retries could replay a final 503 refusal.
export const liveTV = {
    prepareChannelFile: (id: string, selected?: string): RequestSpec<PreparedChannelFile> => ({
        method: "GET", path: `/watch/${encodeURIComponent(id)}${tvQuery({ file_id: selected })}`,
        retry: selected === undefined ? "never" : "safe", replayAfterRefresh: selected !== undefined,
        decode: value => {
            const body = object(value, "watch");
            let detail;
            try { detail = decodeWatchDetail(body); }
            catch { /* Older Servers can supply tracks without durations for ranking. */ }
            return {
                detail: detail?.id === id ? detail : undefined,
                file(file, audio) {
                    // Subtitle preferences are specific to the selected file's library.
                    if (selected === undefined ? !Array.isArray(body.versions) || body.versions.length !== 1 : selected !== file) return undefined;
                    try { return decodeChannelFile(body, id, file, audio); }
                    catch { return undefined; }
                },
            };
        },
    }),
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
    guide: (start: number, end: number, listing: TVListing, position: GuidePosition): RequestSpec<GuidePage> => {
        const { limit, cursor, offset, around } = position;
        if (end <= start || end - start > 21600000 || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new RangeError("Invalid guide window");
        const query = tvQuery({
            start: new Date(start).toISOString(), end: new Date(end).toISOString(), limit, include: "summary", backdrop_width: 640,
            cursor, ...(!cursor && (around ? { around } : offset ? { offset } : {})), ...listing,
        });
        return { method: "GET", path: `/tv/guide${query}`, retry: "safe", decode: value => {
            const page = decodeGuidePage(value);
            checkKind(page, listing.program_kind);
            return page;
        } };
    },
    groups: (cursor?: string): RequestSpec<ReturnType<typeof decodeGroups>> => ({
        method: "GET", path: `/tv/groups${tvQuery({ cursor })}`, retry: "safe", decode: decodeGroups,
    }),
    collections: (): RequestSpec<ReturnType<typeof decodeCollections>> => ({
        method: "GET", path: "/tv/collections?include_hidden=true", retry: "safe", decode: decodeCollections,
    }),
    program: (id: string, channel: string): RequestSpec<LiveTVProgram> => ({
        method: "GET", path: `/tv/programs/${encodeURIComponent(id)}`, retry: "safe", decode: value => decodeProgram(value, id, channel),
    }),
    mark: (kind: "favorites" | "hidden-collections", id: string, marked: boolean): RequestSpec<undefined> => ({
        method: marked ? "PUT" : "DELETE", path: `/tv/${kind}/${encodeURIComponent(id)}`, successStatus: 204,
        retry: "safe", replayAfterRefresh: true, decode: () => undefined,
    }),
    onNow: (cursor?: string, listing: TVListing = {}, limit = 100): RequestSpec<LiveTVOnNowPage> => ({
        method: "GET", path: `/tv/on-now${tvQuery({ limit, cursor, ...listing })}`,
        retry: "safe", decode: value => {
            const page = decodeLiveTVOnNowPage(value);
            checkKind(page, listing.program_kind);
            return page;
        },
    }),
    watched: (channelId: string): RequestSpec<LiveTVOnNowPage> => ({
        method: "GET", path: `/tv/on-now${tvQuery({ channel_id: channelId, upcoming: 5 })}`,
        retry: "safe", decode: decodeLiveTVOnNowPage,
    }),
    tune: (channel: string): RequestSpec<LiveTVTune> => ({
        method: "POST", path: `/tv/channels/${encodeURIComponent(channel)}/tune`, retry: "safe", replayAfterRefresh: true, decode: value => decodeLiveTVTune(value, channel),
    }),
    start: (channel: string, installation: string, player: string, attempt: string, hevc?: LiveHevc): RequestSpec<LiveSession> => ({
        method: "POST", path: `/tv/channels/${encodeURIComponent(channel)}/session`, retry: "never", replayAfterRefresh: true,
        body: { installation_id: installation, player_instance_id: player, attempt_id: attempt, client_capabilities: hevc ?? {} },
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
