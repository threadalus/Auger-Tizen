import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeItemDetail, decodeResumePosition } from "../../src/contracts/v2/catalog.ts";
import { compactVersionLabel, currentEdition, displayVersion, editions, savedPositionIsInEdition, STANDARD_EDITION_LABEL, startVersion, versionLabel, versionSelectorVersions, type PlaybackVariant, type RankedVersion } from "../../src/contracts/v2/versions.ts";
import { playChoices } from "../../src/ui/browseModel.ts";
import { DetailsState } from "../../src/ui/detailsState.ts";
import { ResolutionCap } from "../../src/ui/resolutionCap.ts";
import { fixture } from "./support/fakeSilo.ts";
import { settle } from "./support/clock.ts";
import type { NativeSession } from "../../src/session/session.ts";
import type { RequestSpec } from "../../src/api/http.ts";

// Expected values follow silo-apple DetailVersionSelection.displayVersion, PlaybackEditions.editions
// (d06d51e58b2ac1616a19f704de9b0baf11119030, 7bb5181b16fbef2517a0f082bf61731157d2fd33) and
// DetailPlaybackFormatting.versionShortLabel / versionCompactLabel.

function files(...resolutions: (string | undefined)[]): RankedVersion[] {
    return resolutions.map((resolution, index) => ({ fileId: String.fromCharCode(97 + index), ...(resolution === undefined ? {} : { resolution }) }));
}

function best(versions: readonly RankedVersion[], options: { selected?: string | undefined; last?: string | undefined; quality?: string | undefined } = {}): string | undefined {
    return displayVersion(versions, options.selected, options.last, options.quality)?.fileId;
}

test("Auto keeps the server's file order instead of re-sorting by resolution", () => {
    assert.equal(best(files("720p", "2160p", "1080p")), "a");
    assert.equal(best(files("480p", "720p", "1080p")), "a");
    assert.equal(best(files("2160p", "1080p", "480p")), "a");
});

test("4K and 2160p spellings share one rank, and 8K ranks above them", () => {
    assert.equal(best(files("4K", "1080p"), { quality: "1080p" }), "b");
    assert.equal(best(files("2160p", "4k"), { quality: "1080p" }), "a", "both are one rank over the cap, so server order decides");
    assert.equal(best(files("1920x1080", "1080p", "1080i")), "a");
    assert.equal(best(files("4320p", "2160p", "1080p")), "a", "an 8K file is a known resolution, not an unknown one");
    assert.equal(best(files("8K", "2160p"), { quality: "1080p" }), "b", "the closest file above the cap is the 4K one");
});

test("files without a recognised resolution rank last but stay selectable", () => {
    assert.equal(best(files(undefined, "480p")), "b");
    assert.equal(best(files("SD", undefined, "720p")), "c");
    assert.equal(best(files(undefined, undefined)), "a");
    assert.equal(best(files("")), "a");
    assert.equal(displayVersion([], undefined, undefined, undefined), undefined);
});

test("a selected file wins, then the last-played file, then the ranking", () => {
    const versions = files("2160p", "1080p", "720p");
    assert.equal(best(versions, { selected: "c", last: "b" }), "c");
    assert.equal(best(versions, { last: "b" }), "b");
    assert.equal(best(versions, { selected: "missing", last: "b" }), "b", "Apple falls back past a selection that is gone");
    assert.equal(best(versions, { selected: "missing", last: "missing" }), "a");
});

test("Auto skips later parts of a multi-part presentation", () => {
    const versions: RankedVersion[] = [
        { fileId: "part-2", resolution: "2160p", presentationPartIndex: 2 },
        { fileId: "part-1", resolution: "2160p", presentationPartIndex: 1 },
        { fileId: "single", resolution: "1080p" },
    ];
    assert.equal(displayVersion(versions, undefined, undefined, undefined)?.fileId, "part-1");
    assert.equal(displayVersion(versions.slice(0, 1), undefined, undefined, undefined)?.fileId, "part-2", "a lone later part still plays");
});

test("a stored resolution cap takes the first file in server order that fits, else the closest one above", () => {
    const versions = files("2160p", "1080p", "720p");
    assert.equal(best(versions, { quality: "1080p" }), "b");
    assert.equal(best(versions, { quality: "720p" }), "c");
    assert.equal(best(files("2160p", "1080p"), { quality: "480p" }), "b", "every file is over the cap, so the closest one above it plays");
    assert.equal(best(files("1080p", "2160p"), { quality: "480p" }), "a");
    assert.equal(best(files("2160p", "1080p", "1080p"), { quality: "480p" }), "b", "the first of the closest files above the cap");
    assert.equal(best(files("720p", "1080p", "1080p"), { quality: "1080p" }), "a", "the first fitting file in server order, not the highest");
    assert.equal(best(files("2160p", "1080p", "720p"), { quality: "1080p-high" }), "b");
    assert.equal(best(files(undefined, "2160p"), { quality: "1080p" }), "b", "an unknown resolution plays only when nothing known can");
    assert.equal(best(files(undefined, "720p"), { quality: "1080p" }), "b");
});

test("stored quality spellings that cap nothing are ignored", () => {
    const versions = files("1080p", "2160p", "720p");
    for (const quality of [undefined, "", "  ", "auto", "AUTO", "original", "source", "max", "2160p", "4K", "uhd", "unknown"]) {
        assert.equal(best(versions, { quality }), "a", `quality ${JSON.stringify(quality)}`);
    }
});

test("stored quality tiers and their legacy spellings cap at their resolution", () => {
    const versions = files("2160p", "1080p", "720p", "480p");
    assert.equal(best(versions, { quality: "1080p-high" }), "b");
    assert.equal(best(versions, { quality: " 1080P-Medium " }), "b");
    assert.equal(best(versions, { quality: "1080p-8" }), "b");
    assert.equal(best(versions, { quality: "720p-high" }), "c");
    assert.equal(best(versions, { quality: "720p-medium" }), "c");
    assert.equal(best(versions, { quality: "480p" }), "d");
    assert.equal(best(versions, { quality: "328p" }), "a", "328p ranks nothing, so every ranked file is demoted equally");
    assert.equal(best(versions, { quality: "420p" }), "a", "420p is the old spelling of 328p");
});

test("version labels read resolution, video codec, dynamic range and audio codec, never the edition", () => {
    assert.equal(versionLabel({ resolution: "2160p", codecVideo: "hevc", hdr: true, dolbyVision: "profile 8", codecAudio: "eac3" }), "2160p · HEVC · DV · EAC3");
    assert.equal(versionLabel({ resolution: "2160p", codecVideo: "h265", hdr: true, codecAudio: "truehd" }), "2160p · HEVC · HDR · TrueHD");
    assert.equal(versionLabel({ resolution: "1080p", codecVideo: "h264", hdr: false, codecAudio: "aac" }), "1080p · H.264 · AAC");
    assert.equal(versionLabel({ resolution: "1080p", codecVideo: "avc1", codecAudio: "dts" }), "1080p · H.264 · DTS");
    assert.equal(versionLabel({ resolution: "2160p", codecVideo: "av1" }), "2160p · AV1");
    assert.equal(versionLabel({ codecVideo: "vp9", codecAudio: "opus" }), "VP9 · OPUS");
    assert.equal(versionLabel({ resolution: "  720p  ", dolbyVision: "  " }), "720p");
    assert.equal(versionLabel({}), "");
});

test("the compact label keeps only resolution and dynamic range", () => {
    assert.equal(compactVersionLabel({ resolution: "2160p", hdr: true, dolbyVision: "profile 5" }), "2160p · DV");
    assert.equal(compactVersionLabel({ resolution: "2160p", hdr: true }), "2160p · HDR");
    assert.equal(compactVersionLabel({ resolution: "1080p", hdr: false }), "1080p");
    assert.equal(compactVersionLabel({ hdr: true }), "HDR");
    assert.equal(compactVersionLabel({}), "");
});

const base = { ...fixture("get_catalog_item_ok"), duration_seconds: 7200 };

function detailWith(versions: object[], lastFileId?: string): ReturnType<typeof decodeItemDetail> {
    return decodeItemDetail({ ...base, versions, user_data: { played: false, ...(lastFileId === undefined ? {} : { last_file_id: lastFileId }) } });
}

test("decoded versions carry the resolution and the Apple label without the edition", () => {
    const detail = detailWith([
        { file_id: "x", duration: 7200, resolution: "2160p", codec_video: "hevc", codec_audio: "eac3", hdr: true, edition_raw: "Director's Cut", video_tracks: [{ dolby_vision: "profile 8" }] },
        { file_id: "y", duration: 7200, resolution: "1080p", codec_video: "h264", codec_audio: "aac", hdr: false, container: "mkv", file_size: 8_430_000_000 },
    ]);
    assert.deepEqual(detail.versions.map(file => [file.fileId, file.resolution, file.label, file.compactLabel]), [
        ["x", "2160p", "2160p · HEVC · DV · EAC3", "2160p · DV"],
        ["y", "1080p", "1080p · H.264 · AAC", "1080p"],
    ]);
    assert.equal(detail.versions[1]?.detailLabel, "H.264 · MKV · 8.43 GB");
});

test("Details starts the server's first version, capped by the stored resolution", () => {
    const detail = detailWith([
        { file_id: "uhd", duration: 7200, resolution: "2160p" },
        { file_id: "hd", duration: 7200, resolution: "1080p" },
        { file_id: "sd", duration: 7200, resolution: "720p" },
    ]);
    assert.equal(playChoices(detail)?.fromStart.fileId, "uhd");
    assert.equal(playChoices(detail)?.fromStart.allowAlternateVersions, undefined);
    assert.equal(playChoices(detail, undefined, "1080p")?.fromStart.fileId, "hd");
    assert.equal(playChoices(detail, "sd", "1080p")?.fromStart.fileId, "sd");
    assert.equal(playChoices(detail, "sd")?.fromStart.allowAlternateVersions, false);
    const unsorted = detailWith([
        { file_id: "sd", duration: 7200, resolution: "720p" },
        { file_id: "uhd", duration: 7200, resolution: "2160p" },
    ]);
    assert.equal(playChoices(unsorted)?.fromStart.fileId, "sd", "the client never re-sorts the server's order");
});

test("Details keeps the last-played version over a better-ranked one", () => {
    const detail = detailWith([
        { file_id: "uhd", duration: 7200, resolution: "2160p" },
        { file_id: "sd", duration: 7200, resolution: "720p" },
    ], "sd");
    assert.equal(playChoices(detail)?.fromStart.fileId, "sd");
    assert.equal(playChoices(detail, undefined, "2160p")?.fromStart.fileId, "sd");
});

test("a last-played file that is no longer listed falls back to Auto in the server's order", () => {
    const detail = detailWith([
        { file_id: "uhd", duration: 7200, resolution: "2160p" },
        { file_id: "sd", duration: 7200, resolution: "720p" },
    ], "gone");
    assert.equal(playChoices(detail)?.fromStart.fileId, "uhd");
});

// Cuts: silo-apple DetailEditionSelectionTests at d06d51e58b2ac1616a19f704de9b0baf11119030.
const cut = (fileId: string, resolution: string, editionKey?: string, presentationPartIndex?: number): RankedVersion => ({ fileId, resolution, ...(editionKey === undefined ? {} : { editionKey }), ...(presentationPartIndex === undefined ? {} : { presentationPartIndex }) });

test("with nothing played Details follows the server's playback_variants order of cuts", () => {
    const versions = [cut("theatrical-uhd", "2160p", "theatrical"), cut("standard-hd", "1080p"), cut("extended-uhd", "2160p", "extended")];
    const variants: PlaybackVariant[] = [{ editionKey: "", fileIds: [] }, { editionKey: "theatrical", fileIds: [] }, { editionKey: "extended", fileIds: [] }];
    assert.equal(displayVersion(versions, undefined, undefined, undefined, { variants })?.fileId, "standard-hd", "variant 0 wins though a later cut has a higher resolution");
    assert.equal(displayVersion(versions, undefined, undefined, undefined)?.fileId, "theatrical-uhd", "without variants the first cut in versions wins");
    const reversed: PlaybackVariant[] = [{ editionKey: "Extended ", fileIds: [] }, { editionKey: "", fileIds: [] }];
    assert.equal(displayVersion(versions, undefined, undefined, undefined, { variants: reversed })?.fileId, "extended-uhd", "edition keys are trimmed and lowercased");
    assert.deepEqual(editions(versions, variants).map(edition => edition.id), ["", "theatrical", "extended"]);
});

test("Auto never leaves the cut: the cap picks within the recommended cut only", () => {
    const versions = [cut("dc-uhd", "2160p", "directors_cut"), cut("th-hd", "1080p", "theatrical"), cut("dc-sd", "720p", "directors_cut")];
    assert.equal(displayVersion(versions, undefined, undefined, "1080p")?.fileId, "dc-sd", "the Director's Cut file under the cap, not the Theatrical 1080p");
});

test("a last-played cut whose file is gone keeps Details on that cut", () => {
    const versions = [cut("dc-uhd", "2160p", "directors_cut"), cut("th-hd", "1080p", "theatrical")];
    assert.equal(displayVersion(versions, undefined, "gone", undefined, { lastEditionKey: "theatrical" })?.fileId, "th-hd");
    assert.equal(displayVersion(versions, undefined, "gone", undefined, { lastEditionKey: "unlisted" })?.fileId, "dc-uhd", "an unlisted cut falls back to the server's first");
});

test("two presentations of one cut keep the server's flat versions order", () => {
    const versions = [cut("101", "2160p", "theatrical", 1), cut("102", "1080p", "theatrical"), cut("103", "720p", "theatrical", 1)];
    const variants: PlaybackVariant[] = [{ editionKey: "theatrical", fileIds: ["101", "103"] }, { editionKey: "theatrical", fileIds: ["102"] }];
    const grouped = editions(versions, variants);
    assert.equal(grouped.length, 1);
    assert.deepEqual(grouped[0]?.versions.map(file => file.fileId), ["101", "102", "103"]);
    assert.equal(displayVersion(versions, undefined, undefined, "1080p", { variants })?.fileId, "102");
});

test("a variant lists only the files versions holds, and keeps their listed fields", () => {
    const listed = [{ ...cut("56", "1080p", "theatrical"), effectiveAudioTrackIndex: 2 }];
    const variants: PlaybackVariant[] = [{ editionKey: "theatrical", fileIds: ["56", "999"] }];
    assert.deepEqual(editions([], variants), []);
    const grouped = editions(listed, variants);
    assert.deepEqual(grouped.map(edition => edition.versions.map(file => file.fileId)), [["56"]]);
    assert.equal(grouped[0]?.versions[0], listed[0]);
});

// Saved positions: silo-apple LibraryScopedVersionsTests at 7bb5181b16fbef2517a0f082bf61731157d2fd33.
test("a position saved on a cut the page does not list belongs to another cut", () => {
    const listed = [cut("28", "2160p", "directors_cut")];
    assert.equal(savedPositionIsInEdition(listed[0], listed, "56", "theatrical"), false);
    assert.equal(savedPositionIsInEdition(listed[0], listed, "56", undefined), true, "with no cut named the position is kept");
    assert.equal(savedPositionIsInEdition(listed[0], listed, "28", "theatrical"), true, "the listed last file decides before its key");
    assert.equal(savedPositionIsInEdition(undefined, listed, "56", "theatrical"), true);
    const both = [cut("dc", "2160p", "directors_cut"), cut("th", "1080p", "theatrical"), cut("th-sd", "720p", "theatrical")];
    assert.equal(savedPositionIsInEdition(both[0], both, "th", undefined), false, "another listed cut");
    assert.equal(savedPositionIsInEdition(both[2], both, "th", undefined), true, "another file of the same cut");
    assert.equal(savedPositionIsInEdition(both[0], both, "gone", "directors_cut"), true);
});

test("Details offers Play, not Resume, for a position saved on another library's cut", () => {
    const detail = decodeItemDetail({ ...base, versions: [{ file_id: "28", duration: 7000, resolution: "2160p", edition_key: "directors_cut", edition_raw: "Directors Cut" }], user_data: { played: false, position_seconds: 900, last_file_id: "56", last_edition_key: "theatrical" } });
    assert.equal(playChoices(detail)?.fromStart.fileId, "28");
    assert.equal(playChoices(detail)?.resume, undefined);
    const unknown = decodeItemDetail({ ...base, versions: [{ file_id: "28", duration: 7000, resolution: "2160p", edition_key: "directors_cut" }], user_data: { played: false, position_seconds: 900, last_file_id: "56" } });
    assert.equal(playChoices(unknown)?.resume?.startSeconds, 900, "an unnamed last cut keeps the position");
});

test("Details resumes only on the cut the position was saved on", () => {
    const detail = decodeItemDetail({ ...base, versions: [
        { file_id: "dc", duration: 7000, resolution: "2160p", edition_key: "directors_cut" },
        { file_id: "th", duration: 7000, resolution: "1080p", edition_key: "theatrical" },
        { file_id: "th-sd", duration: 7000, resolution: "720p", edition_key: "theatrical" },
    ], user_data: { played: false, position_seconds: 900, last_file_id: "th" } });
    assert.equal(playChoices(detail)?.resume?.fileId, "th");
    assert.equal(playChoices(detail)?.resume?.startSeconds, 900);
    assert.equal(playChoices(detail, "th-sd")?.resume?.startSeconds, 900, "a picked file of the same cut resumes");
    assert.equal(playChoices(detail, "dc")?.resume, undefined, "a picked file of another cut starts from the beginning");
});

test("decoded detail carries cuts, parts, the server's variants and the last-played cut", () => {
    const detail = decodeItemDetail({ ...base,
        versions: [{ file_id: "a", duration: 1, edition_key: "theatrical", presentation_part_index: 2 }, { file_id: "b", duration: 1 }],
        playback_variants: [{ variant_id: "theatrical|multipart", edition_key: "theatrical", part_count: 2, parts: [
            { part_index: 2, versions: [{ file_id: "a" }] },
            { part_index: 1, versions: [{ file_id: "c" }] },
        ] }, { variant_id: "default", part_count: 1, parts: [] }],
        user_data: { played: false, last_edition_key: "" } });
    assert.deepEqual(detail.versions.map(file => [file.fileId, file.editionKey, file.presentationPartIndex]), [["a", "theatrical", 2], ["b", undefined, undefined]]);
    assert.deepEqual(detail.playbackVariants, [{ editionKey: "theatrical", fileIds: ["c", "a"] }, { editionKey: undefined, fileIds: [] }]);
    assert.equal(detail.watch?.lastEditionKey, "", "an empty key names the unnamed cut");
    const plain = detailWith([{ file_id: "x", duration: 1 }]);
    assert.equal(plain.playbackVariants, undefined);
    assert.equal(plain.watch?.lastEditionKey, undefined);
});

function sessionWith(quality: { value: string | undefined; fail?: boolean }, reads: string[]): NativeSession {
    return { onAuthorityChange: () => () => {}, call: async <T>(request: RequestSpec<T>): Promise<T> => {
        if (request.path.startsWith("/settings/values/effective") && request.path.includes("preferred_quality")) {
            reads.push(request.path);
            if (quality.fail === true) throw new Error("unavailable");
            return new Map(quality.value === undefined ? [] : [["playback.preferred_quality", { value: quality.value }]]) as T;
        }
        throw new Error(`unexpected read ${request.path}`);
    } } as unknown as NativeSession;
}

const cappable = (): ReturnType<typeof decodeItemDetail> => detailWith([
    { file_id: "uhd", duration: 7200, resolution: "2160p" },
    { file_id: "hd", duration: 7200, resolution: "1080p" },
]);

test("Details ranks with the cached cap on first paint and sends no cap request of its own", async () => {
    const reads: string[] = [];
    const session = sessionWith({ value: "1080p" }, reads);
    const cap = new ResolutionCap(session, () => {});
    cap.ensure();
    await settle();
    assert.equal(reads.length, 1);
    const state = new DetailsState(cappable(), session, () => {}, async () => {}, undefined, undefined, () => cap.quality);
    assert.equal(playChoices(state.detail, undefined, state.preferredQuality)?.fromStart.fileId, "hd", "ranked before start");
    state.start();
    await settle();
    try {
        assert.equal(playChoices(state.detail, undefined, state.preferredQuality)?.fromStart.fileId, "hd");
        assert.equal(reads.length, 1, "Details read nothing for the cap");
    } finally { state.stop(); cap.stop(); }
});

test("a Resolution change reloads the cache and ranks the next Details", async () => {
    const reads: string[] = [];
    const quality: { value: string | undefined } = { value: "1080p" };
    let repaints = 0;
    const session = sessionWith(quality, reads);
    const cap = new ResolutionCap(session, () => repaints++);
    cap.ensure();
    cap.ensure();
    await settle();
    assert.deepEqual([reads.length, repaints, cap.quality], [1, 1, "1080p"], "concurrent ensure reads once");
    cap.ensure();
    await settle();
    assert.equal(reads.length, 1, "an answered cache never rereads on its own");
    const first = new DetailsState(cappable(), session, () => {}, async () => {}, undefined, undefined, () => cap.quality);
    assert.equal(playChoices(first.detail, undefined, first.preferredQuality)?.fromStart.fileId, "hd");
    quality.value = "auto";
    cap.reload();
    await settle();
    assert.deepEqual([reads.length, repaints, cap.quality], [2, 2, "auto"]);
    const next = new DetailsState(cappable(), session, () => {}, async () => {}, undefined, undefined, () => cap.quality);
    assert.equal(playChoices(next.detail, undefined, next.preferredQuality)?.fromStart.fileId, "uhd");
    assert.equal(playChoices(first.detail, undefined, first.preferredQuality)?.fromStart.fileId, "uhd", "a Details kept in the stack follows the current cap");
    cap.stop();
});

test("a failed reload keeps the last cap and the next ensure retries it", async () => {
    const reads: string[] = [];
    const quality: { value: string | undefined; fail: boolean } = { value: "1080p", fail: false };
    const cap = new ResolutionCap(sessionWith(quality, reads), () => {});
    cap.ensure();
    await settle();
    quality.fail = true;
    quality.value = "720p";
    cap.reload();
    await settle();
    assert.deepEqual([reads.length, cap.quality], [2, "1080p"], "the failed reload keeps the last answer");
    quality.fail = false;
    cap.ensure();
    await settle();
    assert.deepEqual([reads.length, cap.quality], [3, "720p"]);
    cap.ensure();
    await settle();
    assert.equal(reads.length, 3, "an answered cache stops retrying");
    cap.stop();
});

test("a failed cap read ranks by resolution alone and the next ensure retries", async () => {
    const reads: string[] = [];
    const quality: { value: string | undefined; fail: boolean } = { value: "1080p", fail: true };
    const cap = new ResolutionCap(sessionWith(quality, reads), () => {});
    cap.ensure();
    await settle();
    assert.deepEqual([reads.length, cap.quality], [1, undefined]);
    quality.fail = false;
    cap.ensure();
    await settle();
    assert.deepEqual([reads.length, cap.quality], [2, "1080p"]);
    cap.stop();
});

function gatedSession(): { session: NativeSession; reads: () => number; answer: (value: string | Error) => void } {
    const waiting: ((value: string | Error) => void)[] = [];
    let reads = 0;
    const session = { onAuthorityChange: () => () => {}, call: <T>(request: RequestSpec<T>): Promise<T> => {
        if (!request.path.includes("preferred_quality")) return Promise.reject(new Error(`unexpected read ${request.path}`));
        reads++;
        return new Promise<T>((resolve, reject) => {
            const answer = (value: string | Error): void => value instanceof Error ? reject(value) : resolve(new Map([["playback.preferred_quality", { value }]]) as T);
            waiting.push(answer);
            request.signal?.addEventListener("abort", () => {
                const queued = waiting.indexOf(answer);
                if (queued >= 0) waiting.splice(queued, 1);
                reject(new DOMException("Aborted", "AbortError"));
            }, { once: true });
        });
    } } as unknown as NativeSession;
    return { session, reads: () => reads, answer: value => waiting.shift()?.(value) };
}

test("ready retries a failed first read and resolves once it is answered", async () => {
    const gate = gatedSession();
    const cap = new ResolutionCap(gate.session, () => {});
    cap.ensure();
    gate.answer(new Error("unavailable"));
    await settle();
    assert.deepEqual([gate.reads(), cap.quality], [1, undefined]);
    let ready = false;
    const waited = cap.ready(new AbortController().signal).then(() => { ready = true; });
    await settle();
    assert.deepEqual([gate.reads(), ready], [2, false], "ready retries and waits for the new read");
    gate.answer("1080p");
    await waited;
    assert.equal(cap.quality, "1080p");
    cap.stop();
});

test("ready waits for a read already in flight instead of starting another", async () => {
    const gate = gatedSession();
    const cap = new ResolutionCap(gate.session, () => {});
    cap.ensure();
    let ready = false;
    const waited = cap.ready(new AbortController().signal).then(() => { ready = true; });
    await settle();
    assert.deepEqual([gate.reads(), ready], [1, false]);
    gate.answer("720p");
    await waited;
    assert.deepEqual([gate.reads(), cap.quality], [1, "720p"]);
    cap.stop();
});

test("ready resolves with no cap when the read fails, and when the caller aborts", async () => {
    const gate = gatedSession();
    const cap = new ResolutionCap(gate.session, () => {});
    const failed = cap.ready(new AbortController().signal);
    gate.answer(new Error("unavailable"));
    await failed;
    assert.equal(cap.quality, undefined);
    const controller = new AbortController();
    const aborted = cap.ready(controller.signal);
    controller.abort();
    await aborted;
    assert.equal(gate.reads(), 2);
    cap.stop();
});

test("ready returns at once when the cap is already answered", async () => {
    const gate = gatedSession();
    const cap = new ResolutionCap(gate.session, () => {});
    cap.ensure();
    gate.answer("1080p");
    await settle();
    await cap.ready(new AbortController().signal);
    assert.equal(gate.reads(), 1);
    cap.stop();
});

test("ready keeps waiting when a reload replaces the read it was waiting on", async () => {
    const gate = gatedSession();
    const cap = new ResolutionCap(gate.session, () => {});
    cap.ensure();
    gate.answer("1080p");
    await settle();
    cap.reload();
    let ready = false;
    const waited = cap.ready(new AbortController().signal).then(() => { ready = true; });
    cap.reload();
    await settle();
    assert.deepEqual([gate.reads(), ready, cap.quality], [3, false, "1080p"], "the aborted read does not release ready");
    gate.answer("720p");
    await waited;
    assert.equal(cap.quality, "720p");
    cap.stop();
});

// Expected values follow silo-apple PlaybackSessionBridge.selectVersion, which ranks the
// next episode, On Deck and shuffle picks (preferredFileId nil, no last-used preference).
function started(versions: readonly RankedVersion[], last: string | undefined, quality: string | undefined): string | undefined {
    return startVersion(versions, last, quality)?.fileId;
}

test("a started pick takes the file that fits the cap even when another file was played last", () => {
    assert.equal(started(files("2160p", "1080p", "720p"), "a", "1080p"), "b");
    assert.equal(started(files("720p", "1080p", "2160p"), "c", "1080p-high"), "b");
    assert.equal(started(files("2160p", "1080p", "720p"), "a", "720p"), "c");
});

test("a started pick falls back to the last-played file only when no file fits the cap", () => {
    assert.equal(started(files("2160p", "1080p"), "a", "720p"), "a");
    assert.equal(started(files("2160p", "1080p"), undefined, "720p"), "a");
    assert.equal(started(files("1080p", "2160p"), "b", "480p"), "b");
});

test("a started pick with no cap uses the last-played file, else the highest resolution", () => {
    assert.equal(started(files("720p", "2160p", "1080p"), "a", undefined), "a");
    assert.equal(started(files("720p", "2160p", "1080p"), undefined, undefined), "b");
    assert.equal(started(files("720p", "2160p"), "missing", "auto"), "b");
    assert.equal(started(files("720p", "2160p"), undefined, "4k"), "b");
});

test("a 4K cap on a start stays a rank-4 cap, so the best fitting file beats the last-played one", () => {
    for (const quality of ["2160p", "4k", "4K", "uhd", " UHD "]) {
        assert.equal(started(files("720p", "2160p"), "a", quality), "b", `quality ${JSON.stringify(quality)}`);
    }
    assert.equal(started(files(undefined, "720p"), "a", "2160p"), "b", "an unranked file never fits a cap");
    assert.equal(started(files(undefined, "SD"), "b", "2160p"), "b", "with nothing ranked the last-played file stands");
});

test("a started pick ranks files with no resolution below capped ones and keeps the first listed on a tie", () => {
    assert.equal(started(files(undefined, "720p"), undefined, "1080p"), "b");
    assert.equal(started(files("1080p", "1080p"), undefined, "1080p"), "a");
    assert.equal(started([], undefined, "1080p"), undefined);
});

test("4K cap caps 8K in Details while startVersion keeps 4K over 8K on Auto", () => {
    assert.equal(best(files("4320p", "2160p", "1080p"), { quality: "4k" }), "b");
    assert.equal(best(files("8K", "2160p", "1080p"), { quality: "2160p" }), "b");
    assert.equal(started(files("4320p", "2160p", "1080p"), undefined, "auto"), "b");
    assert.equal(started(files("2160p", "4320p"), undefined, undefined), "a");
});

test("editions honors non-empty playback_variants lists without duplicating or re-adding omitted files", () => {
    const versions: RankedVersion[] = [
        { fileId: "a", resolution: "2160p", editionKey: "theatrical" },
        { fileId: "b", resolution: "1080p", editionKey: "theatrical" },
        { fileId: "c", resolution: "1080p" },
    ];
    const variants: PlaybackVariant[] = [{ editionKey: "theatrical", fileIds: ["a", "c"] }];
    assert.deepEqual(editions(versions, variants).map(cut => [cut.id, cut.versions.map(v => v.fileId)]), [
        ["theatrical", ["a", "c"]],
    ]);
    assert.equal(savedPositionIsInEdition(versions[0], versions, "c", undefined, variants), true);
    const splitVariants: PlaybackVariant[] = [
        { editionKey: "theatrical", fileIds: ["a"] },
        { editionKey: "extended", fileIds: ["c"] },
    ];
    assert.equal(savedPositionIsInEdition(versions[0], versions, "c", undefined, splitVariants), false);
});

test("decodeResumePosition drops another cut's saved position and decodePlaybackVariants handles omitted arrays", () => {
    const watch = {
        content_id: "movie:1",
        type: "movie",
        versions: [
            { file_id: "dc", duration_seconds: 7000, edition_key: "directors_cut" },
            { file_id: "th", duration_seconds: 7000, edition_key: "theatrical" },
        ],
        user_data: { played: false, position_seconds: 900, last_file_id: "th" },
    };
    assert.deepEqual(decodeResumePosition(watch, "movie:1", "th"), { position: 900, duration: 7000 });
    assert.deepEqual(decodeResumePosition(watch, "movie:1", "dc"), { position: undefined, duration: 7000 });

    const detail = decodeItemDetail({
        ...base,
        versions: [{ file_id: "a", duration: 100 }],
        playback_variants: [{ variant_id: "default", edition_key: "theatrical" }, { variant_id: "p", parts: [{ part_index: 1 }] }],
    });
    assert.deepEqual(detail.playbackVariants, [
        { editionKey: "theatrical", fileIds: [] },
        { editionKey: undefined, fileIds: [] },
    ]);
});

test("editions preserve editionRaw labels with Standard fallback and explicit editionId overrides lastFileId (B03)", () => {
    const detail = decodeItemDetail({
        ...base,
        versions: [
            { file_id: "10", duration: 7200, resolution: "2160p", edition_key: "directors_cut", edition_raw: "Director's Cut" },
            { file_id: "11", duration: 7200, resolution: "1080p", edition_key: "directors_cut", edition_raw: "Director's Cut" },
            { file_id: "20", duration: 6800, resolution: "2160p" },
        ],
        playback_variants: [
            { variant_id: "v0", edition_key: "", parts: [{ part_index: 1, versions: [{ file_id: "20" }] }] },
            { variant_id: "v1", edition_key: "directors_cut", edition_raw: "Director's Cut", parts: [{ part_index: 1, versions: [{ file_id: "10" }, { file_id: "11" }] }] },
        ],
        user_data: { played: false, position_seconds: 600, last_file_id: "20", last_edition_key: "" },
    });
    const cuts = editions(detail.versions, detail.playbackVariants);
    assert.deepEqual(cuts.map(c => ({ id: c.id, label: c.label, files: c.versions.map(v => v.fileId) })), [
        { id: "", label: STANDARD_EDITION_LABEL, files: ["20"] },
        { id: "directors_cut", label: "Director's Cut", files: ["10", "11"] },
    ]);
    // Explicit editionId switches Auto to that cut even though lastFileId is on Standard.
    const chosen = displayVersion(detail.versions, undefined, "20", "1080p", { editionId: "directors_cut", lastEditionKey: "", variants: detail.playbackVariants });
    assert.equal(chosen?.fileId, "11");
    assert.equal(currentEdition(detail.versions, chosen, detail.playbackVariants)?.id, "directors_cut");
    assert.deepEqual(versionSelectorVersions(detail.versions, chosen, detail.playbackVariants).map(v => v.fileId), ["10", "11"]);
    // playChoices drops Resume when switching to a different cut than last_file_id.
    const choices = playChoices(detail, undefined, "1080p", "directors_cut");
    assert.equal(choices?.fromStart.fileId, "11");
    assert.equal(choices?.resume, undefined, "saved position on Standard does not apply to Director's Cut");
});
