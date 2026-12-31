import type { AudiobookPlayRequest } from "./player/audiobookController.ts";
import type { PlayRequest as ControllerPlayRequest } from "./player/controller.ts";
import { AudiobookHost } from "./player/audiobookHost.ts";
import { mountChannelPlayer, type ChannelRequest } from "./player/channelPlayer.ts";
import type { PlayerScreen } from "./player/playerScreen.ts";
import { speedRetest } from "./player/speedRetest.ts";
import { startPlayback, type PlayerPlatform } from "./player/startPlayback.ts";
import { samePlaybackContext, type WatchPartyPlaybackContext } from "./player/watchPartySync.ts";
import { DiagnosticsCollector, type DiagnosticsDeviceInfo, type DiagnosticsIncidentRecord, diagnosticsFingerprint, sendDiagnosticsReportFor } from "./diagnostics.ts";
import { connect, type ConnectedServer, type SessionCoreDeps } from "./session/core.ts";
import type { LogoutResult } from "./session/session.ts";
import { mountBrowse, type Browse, type PlayRequest } from "./ui/browse.ts";
import { currentNetwork } from "./ui/connectionSpeed.ts";
import { useArtworkFetch } from "./ui/artworkFetch.ts";
import { initPerformanceMode } from "./ui/performanceMode.ts";
import type { WatchPartyHub } from "./ui/watchPartyHub.ts";
import type { AppDialog } from "./ui/appDialog.ts";
import { mountExitDialog } from "./ui/exitDialog.ts";
import { mountUpdateDialog } from "./ui/updateDialog.ts";
import { declineUpdate, findUpdate } from "./updateCheck.ts";
import { remoteKey } from "./ui/keys.ts";
import { avatarReference, avatarText } from "./ui/profilePicker.ts";
import { mountProfiles, type ProfileHandoff, type ProfileScreens } from "./ui/profiles.ts";
import { actions, button, el, ScreenHost, startupSplash, syncStartupSplash } from "./ui/screen.ts";
import { mountSignIn, rememberServer, type SignInScreens } from "./ui/signIn.ts";
import type { UpdateResult } from "./appUpdate.ts";
import { mountAccounts, type AccountsScreen } from "./ui/accounts.ts";
import { cachedBranding } from "./ui/brandingCache.ts";
import { AccountDirectory, AccountVault, type SavedAccount } from "./session/accounts.ts";
import { openSecretStore } from "./session/secretStore.ts";
import { onCatalogLoaded, translate } from "./i18n/translate.ts";
import { lateRedraw } from "./ui/selectRelease.ts";
import { operations as apiOperations } from "./api/operations.ts";
import { applySeriesLine, playChoices, withStartAudioLanguage } from "./ui/browseModel.ts";
import type { CatalogSubtitleTrack, SubtitleIntent } from "./contracts/v2/preplaySubtitles.ts";
import type { RemoteCommand } from "./contracts/v2/remotePlayback.ts";
import { RemoteDevices } from "./player/remoteDevices.ts";

export interface AppOptions {
    readonly core: SessionCoreDeps;
    readonly diagnostics?: DiagnosticsDeviceInfo;
    readonly player: PlayerPlatform | undefined;
    readonly exit: () => void;
    /** Opens Auger's page in TV-Store, and says whether it opened. Without it, Auger never looks for an update. */
    readonly openUpdateStore?: () => Promise<boolean>;
    /** Saves a newer version for the next start. Missing on TVs that can only update by package. */
    readonly installUpdate?: (version: string, progress: (share: number) => void, signal: AbortSignal) => Promise<UpdateResult>;
    readonly restart?: () => void;
    /** Browse's `allowAudiobooks`. The Samsung TV app leaves it unset; only tests of the hidden audiobook code set it. */
    readonly allowAudiobooks?: boolean;
}

export interface SiloApp { destroy(): void; }

function remoteDeviceName(deviceName: string): string {
    const name = deviceName.trim();
    if (/samsung/i.test(name) && /tv/i.test(name)) return name || "Samsung TV";
    return `${name || "Auger"} Samsung TV`;
}

function remoteSubtitleIntent(fileId: string, file: { readonly subtitles?: readonly CatalogSubtitleTrack[] }, command: RemoteCommand): SubtitleIntent | undefined {
    if (command.subtitlesOff === true) return { kind: "off" };
    const id = command.subtitleTrackId;
    if (id === undefined) return { kind: "auto" };
    const prefix = `file:${fileId}:subtitle:`;
    if (id !== undefined && id.startsWith(prefix)) {
        const indexText = id.slice(prefix.length);
        const index = Number(indexText);
        const track = Number.isInteger(index) && index >= 0 ? file.subtitles?.[index] : undefined;
        if (track !== undefined && id === `${prefix}${index}`) {
            return { kind: "track", signature: {
                source: track.source,
                language: track.language,
                codec: track.codec,
                label: track.label,
                forced: track.forced,
                hearingImpaired: track.hearingImpaired,
            } };
        }
    }
    return undefined;
}

interface ProfileRoute {
    readonly pickerRequested?: boolean;
    readonly skipRemembered?: boolean;
    readonly returnToAccounts?: boolean;
    readonly sessionExpired?: boolean;
    /** The sign-in was opened from Change Account, so Back returns there. */
    readonly fromAccounts?: boolean;
    /** Change Account's Add account: a new account, not a saved one to renew (TVLoginView.signInHeadline). */
    readonly addingAccount?: boolean;
    /** The app's own launch: a restored account may still have to be chosen first. */
    readonly launching?: boolean;
}

export function mountApp(root: HTMLElement, options: AppOptions): SiloApp {
    let signIn: SignInScreens | undefined;
    let profiles: ProfileScreens | undefined;
    let browse: Browse | undefined;
    let player: PlayerScreen | undefined;
    let remoteDevices: RemoteDevices | undefined;
    let activeWatchPartyContext: WatchPartyPlaybackContext | undefined;
    let audiobookHost: AudiobookHost | undefined;
    let profile: ProfileHandoff | undefined;
    let appDialog: AppDialog | undefined;
    let reconcileStartup: (() => void) | undefined;
    let destroyed = false;
    let activeServer: ConnectedServer | undefined;
    let accounts: AccountsScreen | undefined;
    /** AppRouter.choosesAccountFirst: startup needs a choice and several accounts are saved, so Change Account is the root until an account opens. */
    let choosesAccountFirst = false;
    let addProfileOpen = false;
    let deferredWatchParty: {
        readonly server: ConnectedServer;
        readonly active: ProfileHandoff;
        readonly content: Browse;
        readonly context: WatchPartyPlaybackContext;
        readonly hub: WatchPartyHub;
    } | undefined;
    let deferredResumeAfterPlayback = false;
    let connected: ConnectedServer | undefined;
    let startup: ScreenHost | undefined;
    let startupSplashNode: HTMLElement | undefined;
    let stopStartupSplashCatalog: (() => void) | undefined;
    const clearStartupSplash = (): void => {
        stopStartupSplashCatalog?.();
        stopStartupSplashCatalog = undefined;
        startupSplashNode?.remove();
        startupSplashNode = undefined;
        for (const node of root.querySelectorAll(":scope > .auger-startup-splash")) node.remove();
    };
    const showStartupSplash = (): void => {
        clearStartupSplash();
        startupSplashNode = startupSplash();
        root.appendChild(startupSplashNode);
        startupSplashNode.focus({ preventScroll: true });
        stopStartupSplashCatalog = onCatalogLoaded(() => {
            if (startupSplashNode !== undefined) syncStartupSplash(startupSplashNode);
        });
    };
    const diagnostics = new DiagnosticsCollector(
        options.diagnostics ?? { appVersion: options.player?.appVersion ?? APP_VERSION, tvModel: options.core.deviceName ?? "Samsung TV" },
        options.core.clock,
        options.core.publicStorage,
    );
    const autoReportController = new AbortController();
    let autoReportInFlight = false;
    const triggerAutoReport = (incident?: DiagnosticsIncidentRecord): void => {
        if (destroyed || autoReportInFlight) return;
        const report = incident ?? { snapshot: diagnostics.snapshot() };
        const fp = incident === undefined ? diagnosticsFingerprint(report.snapshot, undefined, "app") : diagnostics.claimAutoReport(incident);
        if (fp === undefined || (incident === undefined && !diagnostics.canAutoReport(fp))) return;
        autoReportInFlight = true;
        diagnostics.markAutoAttempt();
        void sendDiagnosticsReportFor(report, activeCore.fetch, { signal: autoReportController.signal, auto: true })
            .then(result => {
                if (result.ok) diagnostics.markAutoDelivered(fp);
            }, () => undefined)
            .finally(() => { autoReportInFlight = false; });
    };
    const classifyError = (value: unknown, fallback: string): string => {
        if (value instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value.name)) return value.name;
        return fallback;
    };
    const onWindowError = (event: ErrorEvent): void => {
        if (destroyed) return;
        // Record only a safe error class identifier; never forward free-form messages that could contain account names or media titles.
        diagnostics.recordAppError(classifyError(event.error, "UncaughtError"));
        triggerAutoReport();
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
        if (destroyed) return;
        diagnostics.recordAppError(classifyError(event.reason, "UnhandledRejection"));
        triggerAutoReport();
    };
    const transient = new Map<string, string>();
    useArtworkFetch(options.core.fetch);
    initPerformanceMode(options.core.publicStorage);
    let activeCore: SessionCoreDeps = { ...options.core, clientVersion: options.core.clientVersion ?? options.player?.appVersion ?? APP_VERSION, fetch: diagnostics.navigation.timedFetch(options.core.fetch), transientAccounts: {
        secrets: openSecretStore(undefined),
        storage: { getItem: key => transient.get(key) ?? null, setItem: (key, value) => { transient.set(key, value); }, removeItem: key => { transient.delete(key); } },
    } };
    const liveAccounts = new Map<string, ConnectedServer>();
    const liveKey = (baseUrl: string, accountId: string): string => JSON.stringify([baseUrl, accountId]);
    activeCore = { ...activeCore, reuseAccount: (baseUrl, accountId) => liveAccounts.get(liveKey(baseUrl, accountId)), beforeAccountSignOut: async (baseUrl, accountId) => {
        const key = liveKey(baseUrl, accountId);
        await liveAccounts.get(key)?.session.retire();
        liveAccounts.delete(key);
    } };

    let videoStartGen = 0;
    let movieSessionGen = 0;
    let cancelPendingVideoBack: (() => void) | undefined;
    const setPlayer = (next: PlayerScreen | undefined): void => {
        player = next;
        remoteDevices?.attachPlayer(next?.remote);
        speedRetest.media("video", next !== undefined);
    };
    const cancelPendingVideoStart = (): void => {
        videoStartGen++;
        cancelPendingVideoBack?.();
        cancelPendingVideoBack = undefined;
        if (player === undefined) speedRetest.media("video", false);
    };

    const closeDialog = (): void => {
        appDialog?.destroy();
        appDialog = undefined;
    };

    const stopContent = (): void => {
        speedRetest.end();
        cancelPendingVideoStart();
        activeWatchPartyContext = undefined;
        deferredWatchParty = undefined;
        deferredResumeAfterPlayback = false;
        addProfileOpen = false;
        accounts?.destroy(); accounts = undefined;
        profile?.signal.removeEventListener("abort", stopContent);
        profile = undefined;
        closeDialog();
        remoteDevices?.destroy();
        remoteDevices = undefined;
        player?.destroy();
        setPlayer(undefined);
        audiobookHost?.destroy();
        audiobookHost = undefined;
        browse?.destroy();
        browse = undefined;
    };

    const showSignIn = (notice?: LogoutResult, chooseServer = false, account?: SavedAccount, address?: string, pickerRequested = false, route?: ProfileRoute): void => {
        clearStartupSplash();
        stopContent();
        if (connected?.session.activeProfile) connected.session.setProfile(undefined, "profile_cleared");
        profiles?.destroy();
        profiles = undefined;
        const live = account ? liveAccounts.get(liveKey(account.baseUrl, account.accountId)) : undefined;
        if (live?.session.signedIn && account) {
            try { live.accounts.directory.select(account.id); }
            catch {
                startup = new ScreenHost(root);
                const controls = [button("retry", translate("common.retry"), () => { startup?.destroy(); startup = undefined; showSignIn(notice, chooseServer, account, address, pickerRequested, route); }), button("accounts", translate("signIn.backToProfiles"), () => { startup?.destroy(); startup = undefined; showProfiles(live, { pickerRequested: true }); })];
                startup.show({ name: "account-selection-error", content: [el("h1", "signin-title", "Could not save the account selection"), actions(controls)], controls, focus: "retry", back: undefined });
                return;
            }
            showProfiles(live, { pickerRequested, skipRemembered: route?.skipRemembered === true }); return;
        }
        signIn = mountSignIn(root, {
            core: { ...activeCore, ...(account ? { localAccountId: account.id } : {}), ...(address || account?.needsSignIn ? { addAccount: true } : {}),
                beforeAccountSignIn: async (baseUrl, accountId) => { await liveAccounts.get(liveKey(baseUrl, accountId))?.session.retire(); },
            },
            ...(address || account ? { address: address ?? account!.baseUrl } : {}),
            ...(account ? { username: account.username } : {}),
            onChangeAccount: () => showAccounts(),
            ...(route?.returnToAccounts ? { returnToAccounts: true } : {}),
            ...(route?.addingAccount ? { addingAccount: true } : {}),
            ...(route?.sessionExpired ? { sessionExpired: true } : {}),
            ...(pickerRequested || route?.fromAccounts || route?.returnToAccounts ? { onCancel: () => showAccounts() } : {}),
            ...(chooseServer ? { chooseServer: true } : {}),
            onSignedIn: server => {
                if (route?.launching && server.restore === "signed_in" && server.profileLaunch.requiresSelectionAtLaunch() && hasSeveralAccounts(server)) chooseAccountFirst(server);
                else showProfiles(server, { pickerRequested, skipRemembered: route?.skipRemembered === true });
            },
            ...(notice === undefined ? {} : { signedOut: notice }),
        });
    };

    const adopt = (server: ConnectedServer): void => {
        connected = server;
        if (server.session.account) liveAccounts.set(liveKey(server.server.http.base.baseUrl, server.session.account.id), server);
    };

    /** Every saved account counts, on any server and signed in or not (ProfileSelectionPrompt). */
    const hasSeveralAccounts = (server: ConnectedServer): boolean => {
        try { return server.accounts.directory.list().length > 1; }
        catch { return false; }
    };

    const chooseAccountFirst = (server: ConnectedServer): void => {
        server.profileLaunch.requireSelection();
        adopt(server);
        choosesAccountFirst = true;
        showAccounts();
    };

    function showProfiles(server: ConnectedServer, route: ProfileRoute = {}): void {
        clearStartupSplash();
        choosesAccountFirst = false;
        adopt(server);
        signIn = undefined;
        profiles = mountProfiles(root, {
            pickerRequested: route.pickerRequested === true, skipRemembered: route.skipRemembered === true,
            onSessionExpired: () => routeWithoutSignedInAccount(server),
            server, launch: server.profileLaunch,
            onChangeServer: () => showAccounts(),
            onSelected: active => showBrowse(server, active),
            onProfileUpdated: summary => {
                if (profile === undefined || profile.profile.id !== summary.id) return;
                profile = { ...profile, profile: summary };
                browse?.updateProfile(summary);
            },
            onSignedOut: result => {
                profiles = undefined;
                const account = result?.server === "not_signed_in" ? server.accounts.directory.list().find(row => row.id === server.accounts.localAccountId) : undefined;
                showSignIn(account ? undefined : result, false, account);
            },
            serverName: () => cachedBranding(activeCore.publicStorage, server.server.http.base.baseUrl)?.serverName,
        });
    }

    // A row can say "sign in again" while its session still works, when the key store refused to save it.
    const hasLiveSession = (row: SavedAccount): boolean => liveAccounts.get(liveKey(row.baseUrl, row.accountId))?.session.signedIn === true;

    // ChangeAccountModel.choose: a saved account that is not open yet opens while Change Account stays up and
    // spins on its card. One that cannot restore quietly (offline, expired, unreadable) goes to the sign-in screen.
    const openFromAccounts = (account: SavedAccount | undefined, address?: string, inPlace?: boolean): Promise<void> | void => {
        const open = account !== undefined && connected?.session.signedIn === true && connected.accounts.localAccountId === account.id;
        if (account !== undefined && inPlace === true && !account.needsSignIn && !open && !hasLiveSession(account)) return restoreFromAccounts(account);
        openWithSignIn(account, address);
    };

    const restoreFromAccounts = async (account: SavedAccount): Promise<void> => {
        const screen = accounts;
        const result = await connect(account.baseUrl, { ...activeCore, localAccountId: account.id }).catch(() => undefined);
        if (accounts !== screen) return;
        if (result?.status === "connected" && result.restore === "signed_in") {
            rememberServer(activeCore, result.server.http.base.baseUrl);
            stopContent();
            // The same cleanup showSignIn does: a Browse session opened this screen with its profile still active.
            if (connected?.session.activeProfile) connected.session.setProfile(undefined, "profile_cleared");
            profiles?.destroy();
            profiles = undefined;
            showProfiles(result, { skipRemembered: true });
            return;
        }
        openWithSignIn(account);
    };

    const openWithSignIn = (account: SavedAccount | undefined, address?: string): void => {
        accounts?.destroy();
        accounts = undefined;
        if (account?.needsSignIn && !hasLiveSession(account)) {
            // ChangeAccountModel.choose: signing in again ends at the picker, as for any chosen account.
            showSignIn(undefined, false, account, address, false, { returnToAccounts: true, skipRemembered: true });
            return;
        }
        // The open account is Switch Profile (picker). Another account skips a remembered
        // profile, except its only PIN-less profile, which opens (AppRouter.openAccount).
        // While startup asks for the account, the open one is chosen like any other (showCurrentAccountPicker).
        const current = !choosesAccountFirst && account !== undefined && connected?.session.signedIn === true && connected.accounts.localAccountId === account.id;
        const adding = account === undefined;
        showSignIn(undefined, adding && address === undefined, account, address, current, {
            fromAccounts: true,
            ...(adding ? { addingAccount: true } : {}),
            returnToAccounts: adding || account?.needsSignIn === true,
            skipRemembered: account !== undefined && !current,
        });
    };

    const routeWithoutSignedInAccount = (server: ConnectedServer): void => {
        // The vault may keep its accounts in memory only, so read the one it writes.
        const directory = server.accounts.directory;
        const expiredId = server.accounts.localAccountId;
        // The vault records this after the listener runs. The route has to see it now.
        try { if (expiredId !== undefined) directory.update(expiredId, { needsSignIn: true }); } catch { /* clear() writes the same flag. */ }
        let rows: readonly SavedAccount[] = [];
        try { rows = directory.list(); } catch { rows = []; }
        // AppRouter.signedOutDestination: another account that can open a profile opens Change Account.
        // The expired one never counts, even when its flag could not be saved.
        if (rows.some(row => row.id !== expiredId && (!row.needsSignIn || hasLiveSession(row)))) { showAccounts(); return; }
        const renewing = rows.find(row => row.id === expiredId) ?? rows.find(row => row.baseUrl === server.server.http.base.baseUrl && row.needsSignIn);
        showSignIn(undefined, false, renewing, undefined, false, { sessionExpired: true });
    };

    const switchServer = (server: ConnectedServer, back: () => void): void => {
        accounts?.destroy();
        let closed = false;
        accounts = mountAccounts(root, activeCore, server, openFromAccounts, () => {
            if (closed) return;
            closed = true;
            accounts = undefined;
            back();
            browse?.notifyOverlayClosed();
            flushDeferredWatchParty();
        });
    };

    const showAccounts = (manage = false): void => {
        clearStartupSplash();
        stopContent();
        profiles?.destroy(); profiles = undefined;
        if (connected?.session.activeProfile) connected.session.setProfile(undefined, "profile_cleared");
        signIn?.destroy(); signIn = undefined;
        accounts?.destroy();
        accounts = mountAccounts(root, activeCore, connected, openFromAccounts, choosesAccountFirst ? undefined : () => {
            accounts = undefined;
            if (connected?.session.signedIn) showProfiles(connected, { pickerRequested: true });
            else showSignIn(undefined, true);
        }, manage);
    };

    const showBrowse = (server: ConnectedServer, active: ProfileHandoff): void => {
        clearStartupSplash();
        if (activeServer !== undefined && activeServer !== server) diagnostics.clear();
        diagnostics.setServerVersion(server.server.serverVersion);
        activeServer = server;
        server.profileLaunch.recordActive();
        stopContent();
        if (destroyed || active.signal.aborted) {
            return;
        }
        profile = active;
        speedRetest.begin(server.session, currentNetwork, !document.hidden);
        // The signal aborts before profile-screen listeners reclaim the root.
        active.signal.addEventListener("abort", stopContent, { once: true });
        // Another profile, a refused PIN or an ended sign-in ends this profile session's evidence; it is never sent later.
        active.signal.addEventListener("abort", () => diagnostics.clear(), { once: true });
        const avatar = avatarReference(active.profile);
        const text = avatarText(active.profile);
        const remoteBusy = (): boolean => appOverlayActive() || audiobookHost?.isActive === true || (browse?.remoteBusy() ?? false);
        const openRemote = async (command: RemoteCommand, signal: AbortSignal): Promise<void> => {
            if (command.contentId === undefined || command.fileId === undefined || command.playbackAttemptId === undefined || command.position === undefined || command.paused === undefined) throw new Error("remote_start_invalid");
            const detail = await server.session.call({ ...apiOperations.getCatalogItem(command.contentId), profileScoped: true, signal });
            if (detail.id !== command.contentId || (detail.type !== "movie" && detail.type !== "episode")) throw new Error("remote_start_unavailable");
            const file = detail.versions.find(version => version.fileId === command.fileId);
            if (file === undefined || file.presentationPartIndex !== undefined || detail.versions.some(version => version.presentationPartIndex !== undefined)) throw new Error("remote_start_unavailable");
            const choices = playChoices(detail, command.fileId, undefined);
            if (choices === undefined) throw new Error("remote_start_unavailable");
            const subtitle = remoteSubtitleIntent(command.fileId, file, command);
            if (subtitle === undefined) throw new Error("remote_start_unavailable");
            let request: ControllerPlayRequest = {
                ...choices.fromStart,
                startSeconds: command.position,
                subtitle,
                remotePlaybackAttemptId: command.playbackAttemptId,
                remoteStartPaused: command.paused,
                overview: detail.overview,
                runtimeMinutes: detail.runtimeMinutes,
                year: detail.year,
                backdropUrl: detail.backdropUrl,
                backdropIsEpisodeStill: detail.backdropIsEpisodeStill,
                seriesBackdropUrl: detail.seriesBackdropUrl,
                ...(file.durationSeconds > 0 ? { durationSeconds: file.durationSeconds } : detail.durationSeconds === undefined ? {} : { durationSeconds: detail.durationSeconds }),
                ...(command.audioTrackId === undefined ? {} : { audioTrackId: command.audioTrackId }),
            };
            request = withStartAudioLanguage(request, file);
            if (detail.type === "episode") request = applySeriesLine(request, {
                ...(detail.seriesTitle === undefined ? {} : { seriesTitle: detail.seriesTitle }),
                ...(detail.seasonNumber === undefined ? {} : { seasonNumber: detail.seasonNumber }),
                ...(detail.episodeNumber === undefined ? {} : { episodeNumber: detail.episodeNumber }),
                ...(detail.episodeLabels === undefined ? {} : { episodeLabels: detail.episodeLabels }),
                ...(detail.airDate === undefined ? {} : { airDate: detail.airDate }),
            });
            // The viewer may have opened something, or the phone withdrawn, while the title loaded.
            if (signal.aborted || remoteBusy()) throw new Error("remote_start_unavailable");
            content.beginPlayback(request);
        };
        const content = mountBrowse(root, {
            livePlatform: options.player,
            server,
            diagnostics,
            ...(options.allowAudiobooks === true ? { allowAudiobooks: true } : {}),
            sendDiagnostics: (collector, signal, category) => sendDiagnosticsReportFor(collector.reportFor(category), activeCore.fetch, { signal }),
            profileName: active.profile.name,
            ...(avatar === undefined ? {} : { profileAvatarUrl: avatar }),
            ...(text === undefined ? {} : { profileAvatarText: text }),
            ...(activeCore.publicStorage === undefined ? {} : { publicStorage: activeCore.publicStorage }),
            onSignOut: () => {
                diagnostics.clear();
                stopContent();
                profiles?.signOut();
            },
            onSwitchServer: back => switchServer(server, back),
            onAccounts: back => {
                accounts?.destroy();
                let closed = false;
                accounts = mountAccounts(root, activeCore, server, openFromAccounts, () => {
                    if (closed) return;
                    closed = true;
                    accounts = undefined;
                    if (active.signal.aborted) {
                        showAccounts();
                        return;
                    }
                    back();
                    flushDeferredWatchParty();
                }, true,
                () => { diagnostics.clear(); active.signal.removeEventListener("abort", stopContent); profiles?.destroy(); profiles = undefined; });
            },
            onChooseProfile: () => {
                stopContent();
                profiles?.switchProfile();
            },
            onAddProfile: back => {
                if (profiles === undefined) {
                    back();
                    return;
                }
                addProfileOpen = true;
                let closed = false;
                const done = (): void => {
                    if (closed) return;
                    closed = true;
                    addProfileOpen = false;
                    back();
                    flushDeferredWatchParty();
                };
                profiles.addProfile(done);
            },
            onPlay: (request) => { void play(server, active, content, request); },
            onPlayChannel: request => { void play(server, active, content, request); },
            onPlayAudiobook: (request) => playAudiobook(active, content, request),
            onWatchPartyContext: (context, hub) => { handleWatchPartyContext(server, active, content, context, hub); },
            isExternalOverlayOpen: appOverlayActive,
            // Home repaints as it loads, which would end a press on the notice.
            onHomeLoaded: () => { void offerUpdate(); },
            ...(options.core.clock === undefined ? {} : { clock: options.core.clock }),
        });
        const host = options.player === undefined
            ? undefined
            : new AudiobookHost(root, {
                server,
                platform: options.player,
                onMinimize: () => {
                    if (!destroyed && !active.signal.aborted && browse === content && player === undefined) content.resumeAfterPlayback();
                },
                onExit: () => {
                    if (!destroyed && !active.signal.aborted && browse === content && player === undefined) content.resumeAfterPlayback();
                },
                onFinished: () => {
                    if (!destroyed && !active.signal.aborted && browse === content && player === undefined) content.resumeAfterPlayback();
                },
                onBackgroundEnd: () => {
                    if (!destroyed && !active.signal.aborted && browse === content && player === undefined) content.refreshAfterBackgroundPlayback();
                },
            });
        audiobookHost = host;
        if (host !== undefined) {
            host.subscribe((view, visible) => {
                speedRetest.media("audiobook", view.phase === "loading" || view.phase === "playing");
                if (destroyed || active.signal.aborted || browse !== content) return;
                const np = host.nowPlaying;
                content.setAudiobookActive(np !== undefined);
                content.setAudiobookNowPlaying(
                    !visible && np !== undefined
                        ? { title: np.title, paused: np.paused, onOpen: () => content.enterAudiobookOverlay(() => host.show()) }
                        : undefined,
                );
            });
        }
        browse = content;
        remoteDevices = new RemoteDevices({
            session: server.session,
            name: remoteDeviceName(options.core.deviceName),
            ...(options.core.clock === undefined ? {} : { clock: options.core.clock }),
            isBusy: remoteBusy,
            open: openRemote,
        });
        remoteDevices.attachPlayer(player?.remote);
        remoteDevices.setVisible(!document.hidden);
        remoteDevices.start();
    };

    const playAudiobook = (active: ProfileHandoff, content: Browse, request: AudiobookPlayRequest): void => {
        cancelPendingVideoStart();
        const resume = (): void => {
            setPlayer(undefined);
            if (!destroyed && !active.signal.aborted && browse === content) {
                content.resumeAfterPlayback();
            }
        };
        if (options.player === undefined || audiobookHost === undefined) {
            setPlayer(unavailablePlayer(root, resume));
            return;
        }
        if (audiobookHost.nowPlaying?.contentId === request.contentId && !request.restart) {
            if (request.startSeconds === undefined) audiobookHost.show();
            else audiobookHost.seekAndShow(request.startSeconds);
            return;
        }
        audiobookHost.start(request);
    };

    const appOverlayActive = (): boolean =>
        accounts !== undefined || addProfileOpen || appDialog !== undefined;

    const flushDeferredWatchParty = (): void => {
        if (destroyed || appOverlayActive()) return;
        const pending = deferredWatchParty;
        deferredWatchParty = undefined;
        if (pending !== undefined) {
            deferredResumeAfterPlayback = false;
            handleWatchPartyContext(pending.server, pending.active, pending.content, pending.context, pending.hub);
            return;
        }
        if (deferredResumeAfterPlayback) {
            deferredResumeAfterPlayback = false;
            if (activeWatchPartyContext === undefined && player === undefined) {
                browse?.resumeAfterPlayback();
            }
        }
    };

    const handleWatchPartyContext = (server: ConnectedServer, active: ProfileHandoff, content: Browse, context: WatchPartyPlaybackContext | undefined, hub: WatchPartyHub): void => {
        if (destroyed || active.signal.aborted || browse !== content) return;
        if (appOverlayActive()) {
            if (context === undefined) {
                deferredWatchParty = undefined;
                if (activeWatchPartyContext !== undefined) {
                    cancelPendingVideoStart();
                    activeWatchPartyContext = undefined;
                    player?.destroy();
                    setPlayer(undefined);
                    deferredResumeAfterPlayback = true;
                }
            } else if (samePlaybackContext(activeWatchPartyContext, context)) {
                deferredWatchParty = undefined;
            } else {
                deferredWatchParty = { server, active, content, context, hub };
            }
            return;
        }
        deferredWatchParty = undefined;
        deferredResumeAfterPlayback = false;
        if (context === undefined) {
            if (activeWatchPartyContext === undefined) return;
            cancelPendingVideoStart();
            activeWatchPartyContext = undefined;
            player?.destroy();
            setPlayer(undefined);
            content.resumeAfterPlayback();
            return;
        }
        if (samePlaybackContext(activeWatchPartyContext, context)) return;
        cancelPendingVideoStart();
        activeWatchPartyContext = context;
        player?.destroy();
        setPlayer(undefined);
        content.enterWatchPartyPlayback();
        void play(server, active, content, hub.playbackRequestFor(context));
    };

    const play = async (server: ConnectedServer, active: ProfileHandoff, content: Browse, request: PlayRequest | ChannelRequest): Promise<void> => {
        cancelPendingVideoStart();
        // The player opens only once an audiobook has stopped; a speed test stops now.
        speedRetest.media("video", true);
        const gen = videoStartGen;
        const room = "channel" in request ? undefined : request.watchPartyContext;
        const isWatchParty = room !== undefined;
        activeWatchPartyContext = room;
        if (!isWatchParty) {
            deferredWatchParty = undefined;
        }
        deferredResumeAfterPlayback = false;
        const isCurrent = (): boolean =>
            !destroyed && !active.signal.aborted && browse === content && gen === videoStartGen;
        const onMovieSession = (): void => { if (isCurrent()) movieSessionGen = gen; };
        // A Stop accepted before exit is already covered by the normal return read.
        const onStopAccepted = (contentId: string): void => {
            if (!destroyed && !active.signal.aborted && browse === content && gen === movieSessionGen && player === undefined) content.refreshAfterPlaybackStop(contentId);
        };
        const resume = (): void => {
            activeWatchPartyContext = undefined;
            setPlayer(undefined);
            if (!destroyed && !active.signal.aborted && browse === content) {
                if (appOverlayActive()) {
                    deferredResumeAfterPlayback = true;
                } else {
                    deferredResumeAfterPlayback = false;
                    content.resumeAfterPlayback();
                }
            }
        };
        if (audiobookHost?.isActive) {
            const releaseBack = (): void => {
                window.removeEventListener("keydown", onPendingBack, true);
                active.signal.removeEventListener("abort", releaseBack);
                if (cancelPendingVideoBack === releaseBack) cancelPendingVideoBack = undefined;
            };
            const onPendingBack = (event: KeyboardEvent): void => {
                if (!isCurrent() || event.defaultPrevented || appDialog !== undefined || remoteKey(event) !== "back") return;
                event.preventDefault();
                event.stopImmediatePropagation();
                cancelPendingVideoStart();
                resume();
            };
            cancelPendingVideoBack = releaseBack;
            window.addEventListener("keydown", onPendingBack, true);
            active.signal.addEventListener("abort", releaseBack, { once: true });
            try {
                await audiobookHost.stop();
            } catch {
                // Best-effort audiobook teardown must not block video playback.
            } finally {
                releaseBack();
            }
            if (!isCurrent()) return;
        }
        if ("channel" in request && request.access?.aborted) {
            resume();
            return;
        }
        const hub = isWatchParty ? content.watchPartyHub() : undefined;
        if (isWatchParty && appOverlayActive()) {
            activeWatchPartyContext = undefined;
            deferredResumeAfterPlayback = true;
            if (room !== undefined && hub !== undefined) {
                deferredWatchParty = { server, active, content, context: room, hub };
            }
            speedRetest.media("video", false);
            return;
        }
        setPlayer(options.player === undefined
            ? unavailablePlayer(root, resume)
            : "channel" in request ? mountChannelPlayer(root, server.session, request, options.player, content.playerSettings(), content.startupSettings(), resume)
            : startPlayback(root, server, request, { onBack: resume, onEnd: resume, onError: resume, onMovieSession, onStopAccepted }, options.player, () => content.spoilers(), activeCore.publicStorage, content.resolutionCap(), diagnostics, record => triggerAutoReport(record), content.playerSettings(), () => content.stillWatchingThreshold(), hub === undefined ? undefined : { hub }, content.startupSettings(), () => content.showsTitleArt()));
    };

    const dialogClosed = (): void => {
        appDialog = undefined;
        browse?.notifyOverlayClosed();
        flushDeferredWatchParty();
        window.setTimeout(() => reconcileStartup?.(), 0);
    };

    const updateController = new AbortController();
    let updateChecked = false;
    /** Once per launch, after Home first loads. If the viewer has moved on from Home, the next launch offers it. */
    const offerUpdate = async (): Promise<void> => {
        const openStore = options.openUpdateStore;
        if (openStore === undefined || updateChecked) return;
        updateChecked = true;
        const current = activeCore.clientVersion ?? APP_VERSION;
        const version = await findUpdate(options.core.fetch, options.core.publicStorage, current, Date.now(), updateController.signal);
        if (version === undefined || destroyed || document.hidden || browse?.showsHome() !== true) return;
        const install = options.installUpdate;
        appDialog = mountUpdateDialog(root, {
            version,
            current,
            ...(install === undefined ? {} : { install: (progress, signal) => install(version, progress, signal) }),
            restart: () => { options.restart?.(); },
            openStore,
            declined: () => declineUpdate(options.core.publicStorage, version, Date.now()),
            closed: dialogClosed,
        });
    };

    const onBack = (event: KeyboardEvent): void => {
        if (destroyed || event.defaultPrevented || remoteKey(event) !== "back" || appDialog !== undefined) {
            return;
        }
        event.preventDefault();
        appDialog = mountExitDialog(root, () => {
            activeServer?.profileLaunch.recordAway();
            player?.destroy();
            setPlayer(undefined);
            audiobookHost?.destroy();
            audiobookHost = undefined;
            options.exit();
            destroy();
        }, dialogClosed);
    };

    const onAudiobookMediaKey = (event: KeyboardEvent): void => {
        if (destroyed || appDialog !== undefined || player !== undefined) return;
        if (audiobookHost === undefined || audiobookHost.nowPlaying === undefined || audiobookHost.isVisible) return;
        if (audiobookHost.handleMediaKey(event)) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    };

    const onOnline = (): void => { speedRetest.online(); };
    const onVisibility = (): void => {
        speedRetest.visible(!document.hidden);
        remoteDevices?.setVisible(!document.hidden);
        if (activeServer === undefined || activeServer.session.activeProfile === undefined) return;
        if (document.hidden) { activeServer.profileLaunch.recordAway(); return; }
        const expired = activeServer.profileLaunch.requiresSelection();
        if (expired) {
            if (hasSeveralAccounts(activeServer)) { chooseAccountFirst(activeServer); return; }
            activeServer.profileLaunch.requireSelection();
            stopContent();
            activeServer.session.setProfile(undefined, "profile_cleared");
            profiles?.switchProfile();
        } else activeServer.profileLaunch.recordActive();
    };
    const onPageHide = (): void => { activeServer?.profileLaunch.recordAway(); destroy(); };
    const destroy = (): void => {
        if (destroyed) {
            return;
        }
        destroyed = true;
        clearStartupSplash();
        autoReportController.abort();
        updateController.abort();
        window.removeEventListener("error", onWindowError);
        window.removeEventListener("unhandledrejection", onUnhandledRejection);
        window.removeEventListener("keydown", onBack);
        window.removeEventListener("keydown", onAudiobookMediaKey, true);
        window.removeEventListener("pagehide", onPageHide);
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("online", onOnline);
        stopContent();
        profiles?.destroy();
        profiles = undefined;
        signIn?.destroy();
        signIn = undefined;
        accounts?.destroy(); accounts = undefined;
        startup?.destroy(); startup = undefined;
    };

    window.addEventListener("error", onWindowError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    window.addEventListener("keydown", onBack);
    window.addEventListener("keydown", onAudiobookMediaKey, true);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    const migrate = async (): Promise<void> => {
        startup?.destroy(); startup = undefined;
        showStartupSplash();
        try {
            const directory = new AccountDirectory(options.core.publicStorage, options.core.randomBytes);
            const selected = directory.list().find(row => row.id === directory.selected);
            const address = selected?.baseUrl ?? options.core.publicStorage?.getItem("silo.native.server");
            if (address) {
                const result = await new AccountVault(openSecretStore(options.core.keyManager), options.core.publicStorage, address, options.core.randomBytes).load();
                if (result.status === "unavailable") throw new Error("Saved accounts unavailable");
            }
            if (destroyed) return;
            const account = directory.list().find(row => row.id === directory.selected);
            if ((!account || account.needsSignIn) && directory.list().some(row => !row.needsSignIn)) showAccounts();
            else showSignIn(undefined, false, account, undefined, false, { launching: true });
        } catch {
            if (destroyed) return;
            clearStartupSplash();
            const host = new ScreenHost(root);
            startup = host;
            const draw = (): void => {
                const controls = [button("retry", translate("common.retry"), () => { void migrate(); }), button("continue", "Continue without saved accounts", () => {
                    startup?.destroy(); startup = undefined;
                    activeCore = { ...activeCore, publicStorage: undefined, keyManager: undefined };
                    showSignIn();
                })];
                host.show({ name: "accounts-storage-error", content: [el("h1", "signin-title", "Saved accounts unavailable"), el("p", "signin-text", "Your saved sign-ins have been kept. Retry, or sign in for this session."), actions(controls)], controls, focus: "retry", back: undefined });
            };
            draw();
            // A cold launch fetches the shown language while this draws, so the button is drawn again when the file lands (the focused control stays).
            let landed = false;
            const late = lateRedraw(() => appDialog !== undefined, () => {
                landed = false;
                if (startup === host) draw();
                else { stopCatalog(); reconcileStartup = undefined; }
            });
            const stopCatalog = onCatalogLoaded(() => { landed = true; late.arrived(); });
            // Closing the exit dialog is no key release the redraw can wait for, so it asks again, after Cancel has put focus back.
            reconcileStartup = () => { if (landed) late.arrived(); };
        }
    };
    void migrate();
    return { destroy };
}

export function unavailablePlayer(root: HTMLElement, back: () => void): PlayerScreen {
    const container = el("div", "signin");
    root.appendChild(container);
    const host = new ScreenHost(container);
    const destroy = (): void => {
        host.destroy();
        container.remove();
    };
    const close = (): void => { destroy(); back(); };
    const control = button("back", translate("common.back"), close);
    host.show({ name: "playback-unavailable", content: [el("h1", "signin-title", "Playback unavailable"), actions([control])], controls: [control], focus: "back", back: close });
    return { destroy };
}
