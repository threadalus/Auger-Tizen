import assert from "node:assert/strict";
import { test } from "node:test";
import {
    probeYouTubeHandoff,
    runHardwareProbe,
    SAMSUNG_YOUTUBE_APP_ID,
    startMediaKeyCapture,
    type ProbeEnvironment,
} from "../../src/diagnosticsHardwareProbe.ts";

class FakeAppControl {
    operation: string;
    uri: string | null | undefined;
    mime: string | null | undefined;
    category: string | null | undefined;
    data: unknown[] | undefined;
    constructor(operation: string, uri?: string | null, mime?: string | null, category?: string | null, data?: unknown[]) {
        this.operation = operation;
        this.uri = uri;
        this.mime = mime;
        this.category = category;
        this.data = data;
    }
}

class FakeAppControlData {
    key: string;
    value: string[];
    constructor(key: string, value: string[]) {
        this.key = key;
        this.value = value;
    }
}

test("runHardwareProbe degrades cleanly on bare browser environments with no Tizen globals", () => {
    const report = runHardwareProbe({}, new Date("2026-12-06T08:00:00.000Z"));
    assert.equal(report.probedAtIso, "2026-12-06T08:00:00.000Z");
    assert.deepEqual(report.device, {
        model: null,
        modelCode: null,
        firmware: null,
        tizenVersion: null,
        hdrSupported: null,
        uhdPanel: null,
        audioOutputMode: null,
    });
    assert.equal(report.youtubeHandoff.appId, SAMSUNG_YOUTUBE_APP_ID);
    assert.equal(report.youtubeHandoff.installed, false);
    assert.equal(report.youtubeHandoff.launchAppControlApiPresent, false);
    assert.equal(report.youtubeHandoff.launchPrivilegeDeclaredInRelease, true);
    assert.deepEqual(report.voiceSearch, {
        webapisVoiceInteraction: [],
        tizenVoiceControl: [],
        webkitSpeechRecognition: false,
    });
    assert.deepEqual(report.avplaySurface, { present: false, methods: [] });
    assert.deepEqual(report.platformCeilings, { smartHubPreviewApi: false, mdnsSocketApi: false });
    assert.deepEqual(report.errors, {});
});

test("runHardwareProbe reads tizen.tvaudiocontrol, falls back to UA Tizen version, and records thrown API errors separately", () => {
    const env: ProbeEnvironment = {
        webapis: {
            productinfo: {
                getModel: () => "QCQS95",
                getModelCode: () => "23_PTM_QD_T09",
                getFirmware: () => { throw new Error("SecurityError"); },
                isUdPanelSupported: () => true,
            },
            avinfo: { isHdrTvSupport: () => true },
            avplay: {
                getStreamingProperty: () => "0",
                setSubtitlePosition: () => undefined,
                setSpeed: () => undefined,
            },
            voiceinteraction: { setVoiceControlListener: () => undefined },
        },
        tizen: {
            ApplicationControl: FakeAppControl,
            ApplicationControlData: FakeAppControlData,
            tvaudiocontrol: { getOutputMode: () => "PCM" },
            application: {
                getAppInfo: (id) => ({ id, name: "YouTube", version: "2.2.0" }),
                launchAppControl: (_ctrl, _id, onSuccess) => onSuccess?.(),
            },
        },
        navigator: {
            userAgent: "Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0) AppleWebKit/537.36",
        },
    };

    const report = runHardwareProbe(env, new Date("2026-12-06T08:30:00.000Z"));
    assert.deepEqual(report.device, {
        model: "QCQS95",
        modelCode: "23_PTM_QD_T09",
        firmware: null,
        tizenVersion: "9.0",
        hdrSupported: true,
        uhdPanel: true,
        audioOutputMode: "PCM",
    });
    assert.deepEqual(report.errors, { "device.firmware": "SecurityError" });
    assert.deepEqual(report.youtubeHandoff, {
        appId: SAMSUNG_YOUTUBE_APP_ID,
        installed: true,
        appVersion: "2.2.0",
        launchAppControlApiPresent: true,
        launchPrivilegeDeclaredInRelease: true,
    });
    assert.deepEqual(report.voiceSearch.webapisVoiceInteraction, ["setVoiceControlListener"]);
    assert.deepEqual(report.avplaySurface, {
        present: true,
        methods: ["getStreamingProperty", "setSpeed", "setSubtitlePosition"],
    });
});

test("probeYouTubeHandoff enforces 11-char IDs, binds tizen.application, formats WebAPIError, and times out cleanly (#1072)", async () => {
    assert.deepEqual(await probeYouTubeHandoff("bad id!", {}), { launched: false, error: "invalid_video_id" });
    assert.deepEqual(await probeYouTubeHandoff("short6", {}), { launched: false, error: "invalid_video_id" });
    assert.deepEqual(await probeYouTubeHandoff("tooLongVideoId123", {}), { launched: false, error: "invalid_video_id" });
    assert.deepEqual(await probeYouTubeHandoff("dQw4w9WgXcQ", {}), { launched: false, error: "launchAppControl_unavailable" });

    let capturedAppId = "";
    let capturedPayload = "";
    let boundThisMatched = false;
    const appApi = {
        launchAppControl(this: unknown, ctrl: unknown, id: string, onSuccess?: () => void) {
            boundThisMatched = this === appApi;
            capturedAppId = id;
            const data = (ctrl as FakeAppControl).data?.[0] as FakeAppControlData | undefined;
            capturedPayload = data?.value[0] ?? "";
            onSuccess?.();
        },
    };
    const env: ProbeEnvironment = {
        tizen: {
            ApplicationControl: FakeAppControl,
            ApplicationControlData: FakeAppControlData,
            application: appApi,
        },
    };
    assert.deepEqual(await probeYouTubeHandoff("dQw4w9WgXcQ", env), { launched: true });
    assert.equal(boundThisMatched, true, "launchAppControl must stay bound to tizen.application");
    assert.equal(capturedAppId, SAMSUNG_YOUTUBE_APP_ID);
    assert.equal(capturedPayload, JSON.stringify({ values: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }));

    const failingEnv: ProbeEnvironment = {
        tizen: {
            ApplicationControl: FakeAppControl,
            ApplicationControlData: FakeAppControlData,
            application: {
                launchAppControl(_ctrl, _id, _onSuccess, onError) {
                    onError?.({ name: "SecurityError", message: "Privilege application.launch denied" });
                },
            },
        },
    };
    assert.deepEqual(await probeYouTubeHandoff("dQw4w9WgXcQ", failingEnv), {
        launched: false,
        error: "SecurityError: Privilege application.launch denied",
    });

    const hangingEnv: ProbeEnvironment = {
        tizen: {
            ApplicationControl: FakeAppControl,
            ApplicationControlData: FakeAppControlData,
            application: { launchAppControl() { /* Never invokes callbacks. */ } },
        },
    };
    assert.deepEqual(await probeYouTubeHandoff("dQw4w9WgXcQ", hangingEnv, 20), {
        launched: false,
        error: "launchAppControl_timeout",
    });
});

test("runHardwareProbe survives throwing WebIDL getters on host objects", () => {
    const throwingAvplay: Record<string, unknown> = {
        setSpeed: () => undefined,
    };
    Object.defineProperty(throwingAvplay, "brokenGetter", {
        enumerable: true,
        get() { throw new Error("InvalidStateError"); },
    });
    const report = runHardwareProbe({ webapis: { avplay: throwingAvplay } }, new Date("2026-12-06T08:45:00.000Z"));
    assert.deepEqual(report.avplaySurface, { present: true, methods: ["setSpeed"] });
});

test("startMediaKeyCapture records only remote media/Back keyCodes and ignores typed characters (#29)", () => {
    const target = new EventTarget();
    let now = 1000;
    const stop = startMediaKeyCapture(target, () => (now += 10));
    const dispatch = (keyCode: number, key: string, repeat = false) => {
        const event = new Event("keydown") as unknown as { keyCode: number; key: string; repeat: boolean };
        event.keyCode = keyCode;
        event.key = key;
        event.repeat = repeat;
        target.dispatchEvent(event as unknown as Event);
    };
    dispatch(80, "p"); // Typed password character -> ignored.
    dispatch(49, "1"); // Typed PIN digit -> ignored.
    dispatch(415, "MediaPlay");
    dispatch(19, "MediaPause");
    dispatch(417, "MediaFastForward", true);
    const samples = stop();
    dispatch(412, "MediaRewind"); // Ignored after stop().
    assert.deepEqual(samples, [
        { keyCode: 415, repeat: false, atMs: 1010 },
        { keyCode: 19, repeat: false, atMs: 1020 },
        { keyCode: 417, repeat: true, atMs: 1030 },
    ]);
});
