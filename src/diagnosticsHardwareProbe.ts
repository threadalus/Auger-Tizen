/**
 * Single-session S95C Hardware API Inventory Probe.
 *
 * Inventories Tizen API surface availability (#1072 YouTube handoff APIs, #1070 voice search APIs,
 * #1074-#1077 AVPlay method surface, #1065/#1066/#244 Smart Hub & LAN privilege ceilings, #29
 * physical remote media key codes, #985 model/HDR reporting) into one redacted JSON snapshot.
 * Live playback behaviors (such as AVPlay subtitle clock alignment and vertical placement for #1077)
 * still require manual verification during playback on physical hardware.
 *
 * Intentionally exposes no production UI surface; invoked explicitly over the S95C debug
 * connection (`window.__augerHardwareProbe.run()`).
 */

import { canLaunchApps, formatPlatformError, launchApp } from "./appLaunch.ts";

export interface ProbeEnvironment {
    readonly webapis?: {
        readonly productinfo?: {
            getModel?(): string;
            getModelCode?(): string;
            getFirmware?(): string;
            isUdPanelSupported?(): boolean;
        };
        readonly avinfo?: {
            isHdrTvSupport?(): boolean;
        };
        readonly avplay?: Record<string, unknown>;
        readonly tvaudiocontrol?: {
            getOutputMode?(): unknown;
        };
        readonly voiceinteraction?: Record<string, unknown>;
        readonly preview?: Record<string, unknown>;
    };
    readonly tizen?: {
        readonly ApplicationControl?: new (operation: string, uri?: string | null, mime?: string | null, category?: string | null, data?: unknown[]) => unknown;
        readonly ApplicationControlData?: new (key: string, value: string[]) => unknown;
        readonly application?: {
            getAppInfo?(id: string): { readonly name?: string; readonly version?: string; readonly id?: string };
            launchAppControl?(
                appControl: unknown,
                id: string,
                onSuccess?: () => void,
                onError?: (error: unknown) => void,
            ): void;
        };
        readonly tvaudiocontrol?: {
            getOutputMode?(): unknown;
        };
        readonly voicecontrol?: Record<string, unknown>;
        readonly systeminfo?: {
            getCapability?(key: string): unknown;
        };
    };
    readonly navigator?: {
        readonly userAgent?: string;
    };
    readonly ApplicationControl?: new (operation: string, uri?: string | null, mime?: string | null, category?: string | null, data?: unknown[]) => unknown;
    readonly ApplicationControlData?: new (key: string, value: string[]) => unknown;
    readonly webkitSpeechRecognition?: unknown;
}

export interface HardwareProbeReport {
    readonly probedAtIso: string;
    readonly device: {
        readonly model: string | null;
        readonly modelCode: string | null;
        readonly firmware: string | null;
        readonly tizenVersion: string | null;
        readonly hdrSupported: boolean | null;
        readonly uhdPanel: boolean | null;
        readonly audioOutputMode: string | null;
    };
    readonly youtubeHandoff: {
        readonly appId: string;
        readonly installed: boolean;
        readonly appVersion: string | null;
        /** True when `tizen.application.launchAppControl` and constructors exist. */
        readonly launchAppControlApiPresent: boolean;
        readonly launchPrivilegeDeclaredInRelease: boolean;
        readonly error?: string;
    };
    readonly voiceSearch: {
        readonly webapisVoiceInteraction: readonly string[];
        readonly tizenVoiceControl: readonly string[];
        readonly webkitSpeechRecognition: boolean;
    };
    readonly avplaySurface: {
        readonly present: boolean;
        readonly methods: readonly string[];
    };
    readonly platformCeilings: {
        readonly smartHubPreviewApi: boolean;
        readonly mdnsSocketApi: boolean;
    };
    /** Non-empty when a queried platform API threw at runtime (kept distinct from unavailable `null` fields). */
    readonly errors: Readonly<Record<string, string>>;
}

export interface MediaKeySample {
    readonly keyCode: number;
    readonly repeat: boolean;
    readonly atMs: number;
}

export const SAMSUNG_YOUTUBE_APP_ID = "111299001912";
export const YOUTUBE_PROBE_TIMEOUT_MS = 5000;

/** Known Samsung remote media/transport/Back keyCodes; printable text keys are excluded so credentials/PINs are never recorded. */
const REMOTE_MEDIA_KEY_CODES = new Set<number>([
    19,    // MediaPause
    412,   // MediaRewind
    413,   // MediaStop
    415,   // MediaPlay
    417,   // MediaFastForward
    10009, // Return / Back
    10232, // MediaTrackPrevious
    10233, // MediaTrackNext
    10252, // MediaPlayPause
]);

function safeCall<T>(field: string, fn: (() => T | undefined) | undefined, errors: Record<string, string>): T | null {
    if (typeof fn !== "function") return null;
    try {
        const value = fn();
        return value === undefined ? null : value;
    } catch (error) {
        errors[field] = formatPlatformError(error);
        return null;
    }
}

function methodNames(obj: Record<string, unknown> | undefined): readonly string[] {
    if (obj === undefined || obj === null) return [];
    const names = new Set<string>();
    const collect = (target: object, keys: readonly string[]): void => {
        for (const key of keys) {
            if (key === "constructor") continue;
            try {
                const desc = Object.getOwnPropertyDescriptor(target, key);
                if (desc !== undefined && "value" in desc && typeof desc.value === "function") {
                    names.add(key);
                } else if (desc === undefined && typeof obj[key] === "function") {
                    names.add(key);
                }
            } catch {
                // Ignore WebIDL getters that throw in inactive states (e.g., AVPlay NONE).
            }
        }
    };
    try { collect(obj, Object.keys(obj)); } catch { /* Ignore non-enumerable host proxies. */ }
    try {
        const proto = Object.getPrototypeOf(obj) as object | null;
        if (proto !== null && proto !== Object.prototype) {
            collect(proto, Object.getOwnPropertyNames(proto));
        }
    } catch { /* Ignore restricted host prototypes. */ }
    return [...names].sort();
}

function fallbackTizenVersion(env: ProbeEnvironment): string | null {
    const ua = typeof env.navigator?.userAgent === "string" ? env.navigator.userAgent : "";
    const match = /Tizen\s+([0-9.]+)/i.exec(ua);
    return match?.[1] ?? null;
}

export function runHardwareProbe(env: ProbeEnvironment = globalThis as unknown as ProbeEnvironment, now = new Date()): HardwareProbeReport {
    const errors: Record<string, string> = {};
    const product = env.webapis?.productinfo;
    const avinfo = env.webapis?.avinfo;
    const systeminfo = env.tizen?.systeminfo;
    const tizenVersionRaw = safeCall("device.tizenVersion", systeminfo?.getCapability ? () => systeminfo.getCapability?.("http://tizen.org/feature/platform.version") : undefined, errors);
    const tizenVersion = typeof tizenVersionRaw === "string" && tizenVersionRaw.trim() !== ""
        ? tizenVersionRaw.trim()
        : fallbackTizenVersion(env);
    // Samsung TV exposes `tizen.tvaudiocontrol`; fall back to `webapis.tvaudiocontrol` if shimmed there.
    const audioControl = env.tizen?.tvaudiocontrol ?? env.webapis?.tvaudiocontrol;
    const audioOutRaw = safeCall("device.audioOutputMode", audioControl?.getOutputMode ? () => audioControl.getOutputMode?.() : undefined, errors);

    let ytInstalled = false;
    let ytVersion: string | null = null;
    let ytError: string | undefined;
    const appApi = env.tizen?.application;
    if (appApi !== undefined && typeof appApi.getAppInfo === "function") {
        try {
            const info = appApi.getAppInfo(SAMSUNG_YOUTUBE_APP_ID);
            ytInstalled = info !== undefined && info !== null;
            ytVersion = typeof info?.version === "string" ? info.version : null;
        } catch (error) {
            ytInstalled = false;
            ytError = formatPlatformError(error);
            errors["youtubeHandoff.getAppInfo"] = ytError;
        }
    }

    const avplay = env.webapis?.avplay;
    return {
        probedAtIso: now.toISOString(),
        device: {
            model: safeCall("device.model", product?.getModel ? () => product.getModel?.() : undefined, errors),
            modelCode: safeCall("device.modelCode", product?.getModelCode ? () => product.getModelCode?.() : undefined, errors),
            firmware: safeCall("device.firmware", product?.getFirmware ? () => product.getFirmware?.() : undefined, errors),
            tizenVersion,
            hdrSupported: safeCall("device.hdrSupported", avinfo?.isHdrTvSupport ? () => avinfo.isHdrTvSupport?.() : undefined, errors),
            uhdPanel: safeCall("device.uhdPanel", product?.isUdPanelSupported ? () => product.isUdPanelSupported?.() : undefined, errors),
            audioOutputMode: audioOutRaw === null ? null : String(audioOutRaw),
        },
        youtubeHandoff: {
            appId: SAMSUNG_YOUTUBE_APP_ID,
            installed: ytInstalled,
            appVersion: ytVersion,
            launchAppControlApiPresent: canLaunchApps(env),
            launchPrivilegeDeclaredInRelease: true,
            ...(ytError === undefined ? {} : { error: ytError }),
        },
        voiceSearch: {
            webapisVoiceInteraction: methodNames(env.webapis?.voiceinteraction),
            tizenVoiceControl: methodNames(env.tizen?.voicecontrol),
            webkitSpeechRecognition: typeof env.webkitSpeechRecognition === "function",
        },
        avplaySurface: {
            present: avplay !== undefined && avplay !== null,
            methods: methodNames(avplay),
        },
        platformCeilings: {
            smartHubPreviewApi: env.webapis?.preview !== undefined && env.webapis?.preview !== null,
            // Browser/WGT runtimes expose no raw UDP/mDNS socket API under standard Public privileges.
            mdnsSocketApi: false,
        },
        errors,
    };
}

/**
 * Dry-run or live YouTube Cobalt TV deep-link probe (#1072).
 * Rejects non-11-character video IDs before invoking Tizen `launchAppControl`, and bounds
 * callback wait time so a silent platform refusal never hangs the debug session.
 */
export function probeYouTubeHandoff(
    videoId: string,
    env: ProbeEnvironment = globalThis as unknown as ProbeEnvironment,
    timeoutMs: number = YOUTUBE_PROBE_TIMEOUT_MS,
): Promise<{ readonly launched: boolean; readonly error?: string }> {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        return Promise.resolve({ launched: false, error: "invalid_video_id" });
    }
    return launchApp({
        appId: SAMSUNG_YOUTUBE_APP_ID,
        operation: "http://tizen.org/appcontrol/operation/view",
        key: "PAYLOAD",
        value: JSON.stringify({ values: `https://www.youtube.com/watch?v=${videoId}` }),
    }, env, timeoutMs);
}

/**
 * Captures raw Samsung remote media/Back keyCodes for #29 verification without interfering with
 * app handlers or ever recording printable characters / typed credentials.
 */
export function startMediaKeyCapture(target: Pick<EventTarget, "addEventListener" | "removeEventListener">, clockNow: () => number = () => Date.now()): () => readonly MediaKeySample[] {
    const samples: MediaKeySample[] = [];
    const onKeyDown = (event: Event): void => {
        const keyEvent = event as KeyboardEvent;
        if (!REMOTE_MEDIA_KEY_CODES.has(keyEvent.keyCode)) return;
        samples.push({
            keyCode: keyEvent.keyCode,
            repeat: Boolean(keyEvent.repeat),
            atMs: clockNow(),
        });
    };
    target.addEventListener("keydown", onKeyDown, true);
    return () => {
        target.removeEventListener("keydown", onKeyDown, true);
        return [...samples];
    };
}
