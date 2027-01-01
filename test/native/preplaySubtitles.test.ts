import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCatalogSubtitles, decodeSubtitlePreferences, type CatalogSubtitleTrack, type SubtitlePreferences } from "../../src/contracts/v2/preplaySubtitles.ts";
import { detailsSubtitle, initialSubtitle, language, playableIntent, preferredCatalogSubtitle, startSubtitleTrackId, savedSubtitle } from "../../src/player/preplaySubtitles.ts";
import { subtitlePillSummary, titleIndicatesCommentary } from "../../src/player/trackLabels.ts";
import type { AudioTrackInfo, SubtitleTrack } from "../../src/contracts/v2/playback.ts";
import { decodeItemDetail, type PlayableFile } from "../../src/contracts/v2/catalog.ts";
import { fixture } from "./support/fakeSilo.ts";
import { withStartAudioLanguage } from "../../src/ui/browseModel.ts";

const track: SubtitleTrack = { trackId: "file:42:subtitle:9", combinedIndex: 9, source: "embedded", delivery: "sidecar", label: "English", codec: "srt", language: "en", forced: false, hearingImpaired: false, url: undefined, streamIndex: undefined, containerTrackId: undefined, nativeSelectable: undefined, hlsRendition: undefined };
const forced: SubtitleTrack = { ...track, trackId: "file:42:subtitle:12", combinedIndex: 12, forced: true, label: "Forced" };
const prefs: SubtitlePreferences = { mode: "auto", language: "en", audioLanguage: "ja", showForced: true, signature: undefined };

test("subtitle Auto compares actual audio language and preserves explicit Off", () => {
    assert.equal(initialSubtitle({ kind: "auto" }, [forced, track], prefs), track.trackId);
    assert.equal(initialSubtitle({ kind: "auto" }, [forced, track], { ...prefs, audioLanguage: "eng" }), forced.trackId);
    assert.equal(initialSubtitle({ kind: "auto" }, [forced, track], { ...prefs, audioLanguage: "en", showForced: false }), undefined);
    assert.equal(initialSubtitle({ kind: "auto" }, [forced, track], { ...prefs, mode: "off", audioLanguage: "en" }), forced.trackId);
    assert.equal(initialSubtitle({ kind: "off" }, [forced, track], prefs), undefined);
    assert.equal(initialSubtitle({ kind: "auto" }, [forced, track], { ...prefs, language: "" }), undefined);
    assert.equal(initialSubtitle({ kind: "auto" }, [forced, track], { ...prefs, audioLanguage: undefined }), track.trackId);
});

test("Auto omits the pre-start subtitle when the playing audio language is unknown", () => {
    const rows = [{ selectionIndex: 0, externalPath: "", source: "embedded" as const, language: "en", codec: "srt", label: "English", forced: false, hearingImpaired: false }];
    assert.equal(startSubtitleTrackId("42", { kind: "auto" }, rows, { ...prefs, audioLanguage: undefined }), undefined);
    assert.equal(startSubtitleTrackId("42", { kind: "auto" }, rows, { ...prefs, audioLanguage: "en" }), undefined);
    assert.equal(startSubtitleTrackId("42", { kind: "auto" }, rows, { ...prefs, audioLanguage: "ja" }), "file:42:subtitle:0");
    assert.equal(startSubtitleTrackId("42", { kind: "off" }, rows, prefs), undefined);
});

test("a server-shaped catalog names the signs track by the combined ordinal and does not name a downloaded row", () => {
    // Catalog order is every embedded row, then every external row. Downloaded rows exist only on the plan.
    const catalog = decodeCatalogSubtitles({
        subtitle_tracks: [
            { index: 97, external: false, language: "eng", codec: "ass", title: "English (Signs)", forced: true },
            { index: 1, external: false, language: "jpn", codec: "pgs", title: "Japanese" },
            { index: 2, external: false, language: "fre", codec: "dvd_subtitle", title: "French" },
            { external: true, language: "eng", codec: "srt", title: "English", file_name: "English.srt" },
        ],
    }, "version");
    const signs = catalog[0];
    const external = catalog[3];
    assert.ok(signs && external);
    assert.equal(startSubtitleTrackId("42", { kind: "track", signature: signs }, catalog), "file:42:subtitle:1");
    assert.equal(startSubtitleTrackId("42", { kind: "track", signature: external }, catalog), "file:42:subtitle:0");
    const downloaded = { selectionIndex: 4, externalPath: "", source: "downloaded" as const, language: "spa", codec: "srt", label: "Spanish (downloaded)", forced: false, hearingImpaired: false };
    assert.equal(startSubtitleTrackId("42", { kind: "track", signature: downloaded }, [...catalog, downloaded]), undefined);
});

test("a pre-start pick skips an embedded row the server cannot deliver and keeps later ordinals", () => {
    const unroutable = { selectionIndex: 0, externalPath: "", source: "embedded" as const, language: "en", codec: undefined, label: "English", forced: false, hearingImpaired: false };
    const routable = { ...unroutable, selectionIndex: 1, codec: "srt", label: "English SDH", hearingImpaired: true };
    for (const mode of ["auto", "always"] as const) {
        assert.equal(startSubtitleTrackId("42", { kind: "auto" }, [unroutable], { ...prefs, mode }), undefined, mode);
        assert.equal(startSubtitleTrackId("42", { kind: "auto" }, [unroutable, routable], { ...prefs, mode }), "file:42:subtitle:1", mode);
    }
    assert.equal(startSubtitleTrackId("42", { kind: "track", signature: unroutable }, [unroutable]), undefined);
    // After start the plan inventory goes through the same rule, so no track change names the row.
    const planRow: SubtitleTrack = { ...track, trackId: "file:42:subtitle:0", combinedIndex: 0, codec: undefined };
    assert.equal(initialSubtitle({ kind: "track", signature: { ...unroutable, codec: undefined } }, [planRow]), undefined);
    assert.equal(initialSubtitle({ kind: "auto" }, [planRow], { ...prefs, mode: "always" }), undefined);
});

test("a saved downloaded subtitle names no catalog row before start", () => {
    const spanish = { selectionIndex: 0, externalPath: "", source: "embedded" as const, language: "es", codec: "srt", label: "Spanish", forced: false, hearingImpaired: false };
    const downloaded = { ...spanish, source: "downloaded" as const, label: "Spanish (downloaded)" };
    assert.equal(startSubtitleTrackId("42", { kind: "auto" }, [spanish], { ...prefs, mode: "always", language: "es", signature: downloaded }), undefined);
    assert.equal(startSubtitleTrackId("42", { kind: "auto" }, [spanish], { ...prefs, mode: "always", language: "es" }), "file:42:subtitle:0");
    assert.equal(startSubtitleTrackId("42", auto, [spanish], { ...anyLanguage, signature: downloaded }), undefined);
    const forcedEnglish = { ...spanish, language: "en", forced: true, label: "English (Forced)" };
    assert.equal(startSubtitleTrackId("42", { kind: "auto" }, [forcedEnglish], { ...prefs, mode: "off", audioLanguage: "en", signature: downloaded }), "file:42:subtitle:0", "Off still names the forced track");
});

test("a Details audio pick decides which language Auto compares before start", () => {
    const audio = (language: string, isDefault: boolean): AudioTrackInfo => ({ isDefault, language, codec: "aac", channels: 2, title: undefined });
    const file = {
        fileId: "42", durationSeconds: 60, played: false, positionSeconds: undefined, lastFileId: undefined,
        effectiveAudioTrackIndex: 0, audio: [audio("en", true), audio("ja", false)],
        subtitles: [{ selectionIndex: 0, externalPath: "", source: "embedded" as const, language: "en", codec: "srt", label: "English", forced: false, hearingImpaired: false }],
        effectiveSubtitle: { ...prefs, audioLanguage: undefined },
    } as unknown as PlayableFile;
    const request = { contentId: "movie:1", fileId: "42", audioTrackId: "file:42:audio:1" };
    const hinted = withStartAudioLanguage(request as never, file) as { subtitlePreferences?: SubtitlePreferences };
    assert.equal(hinted.subtitlePreferences?.audioLanguage, "ja");
    const defaulted = withStartAudioLanguage({ contentId: "movie:1", fileId: "42" } as never, file) as { subtitlePreferences?: SubtitlePreferences };
    assert.equal(defaulted.subtitlePreferences?.audioLanguage, "en");
});

test("subtitle identities come only from the actual inventory, with exact and regional preferences", () => {
    const british = { ...track, trackId: "file:73:subtitle:6", language: "en-GB" };
    assert.equal(initialSubtitle({ kind: "track", signature: british }, [british]), british.trackId);
    assert.equal(initialSubtitle({ kind: "auto" }, [track, british], { ...prefs, language: "en-GB" }), british.trackId);
    assert.equal(initialSubtitle({ kind: "auto" }, [track, british], { ...prefs, mode: "always", signature: british }), british.trackId);
    assert.throws(() => initialSubtitle({ kind: "track", signature: track }, []));
    assert.throws(() => initialSubtitle({ kind: "track", signature: track }, [track, { ...track, trackId: "file:42:subtitle:10" }]));
});

test("preplay subtitle decoders validate file identity and retain display metadata without inventing playback IDs", () => {
    const rows = decodeCatalogSubtitles({ subtitle_tracks: [{ index: 27, external: true, title: "English", language: "en", codec: "srt", forced: false }] }, "file");
    assert.equal("index" in (rows[0] ?? {}), false);
    assert.equal(rows[0]?.source, "external");
    assert.equal("trackId" in (rows[0] ?? {}), false);
    const body = { content_id: "movie:1", versions: [{ file_id: "42", audio_tracks: [{ default: true, language: "ja" }] }], effective_subtitle_mode: "always", effective_subtitle_language: "en", effective_show_forced_subtitles: false };
    assert.deepEqual(decodeSubtitlePreferences(body, "movie:1", "42", "file:42:audio:0"), { mode: "always", language: "en", audioLanguage: "ja", showForced: false, signature: undefined });
    assert.equal(decodeSubtitlePreferences({ ...body, effective_subtitle_track_signature: { language: "en", forced: false, hearing_impaired: false } }, "movie:1", "42", undefined).signature?.source, "unknown", "saved signatures can omit their source");
    for (const bad of [{ ...body, content_id: "other" }, { ...body, versions: [] }, { ...body, effective_subtitle_mode: "invalid" }, { ...body, effective_show_forced_subtitles: 1 }]) assert.throws(() => decodeSubtitlePreferences(bad, "movie:1", "42", undefined));
    assert.equal(decodeCatalogSubtitles({ subtitle_tracks: [{ language: "en" }] }, "file").length, 1, "zero stream indexes may be omitted");
    for (const value of [{ subtitle_tracks: {} }, { subtitle_tracks: [{ language: 1 }] }, { subtitle_tracks: [{ index: 0, external: "yes" }] }]) assert.throws(() => decodeCatalogSubtitles(value, "file"));
});

test("the automatic and initial pick never choose a track the plan flags unplayable", () => {
    const broken = { ...track, trackId: "file:42:subtitle:3", combinedIndex: 3, unplayable: true };
    const brokenForced = { ...forced, unplayable: true };
    assert.equal(initialSubtitle({ kind: "auto" }, [broken, track], prefs), track.trackId, "the preferred-language pick skips it");
    assert.equal(initialSubtitle({ kind: "auto" }, [broken], prefs), undefined, "nothing playable leaves subtitles off");
    assert.equal(initialSubtitle({ kind: "auto" }, [brokenForced, track], { ...prefs, audioLanguage: "en" }), undefined, "a forced pick skips it");
    assert.equal(initialSubtitle({ kind: "auto" }, [broken, track], { ...prefs, mode: "always", signature: broken }), track.trackId, "a saved signature never lands on it");
    assert.equal(initialSubtitle({ kind: "auto" }, [{ ...track, unplayable: false }], prefs), track.trackId, "an explicit false stays pickable");
    const french = { ...broken, language: "fr", label: "French" };
    assert.equal(initialSubtitle({ kind: "track", signature: french }, [french, track]), undefined, "a chosen unplayable track starts with subtitles off, as Apple does");
    assert.throws(() => initialSubtitle({ kind: "track", signature: french }, [track]), "a chosen track missing from the plan is still an error");
});

test("without a usable subtitle language only a saved track or forced subtitles in the playing audio language can start", () => {
    const korean = { ...track, language: "ko", label: "Korean", isDefault: true as const };
    for (const mode of ["auto", "always"] as const) for (const language of [undefined, "", "  ", "und", " UND ", "@@@"]) {
        const settings = { ...prefs, mode, language };
        const check = (rows: SubtitleTrack[], preferences: SubtitlePreferences, expected: number | undefined): void => {
            const catalog = rows.map((row, index) => ({ ...row, selectionIndex: index, externalPath: "" }));
            const message = `${mode}, language ${JSON.stringify(language)}, audio ${preferences.audioLanguage}, forced ${preferences.showForced}`;
            assert.equal(startSubtitleTrackId("42", auto, catalog, preferences), expected === undefined ? undefined : `file:42:subtitle:${expected}`, message);
            assert.equal(initialSubtitle(auto, rows, preferences, rows[0]?.trackId), expected === undefined ? undefined : rows[expected]?.trackId, message);
        };
        check([], settings, undefined);
        check([korean], settings, undefined);
        check([korean, { ...forced, label: "English (CC)", forced: false }], settings, undefined);
        check([korean, forced], settings, undefined);
        for (const audioLanguage of [undefined, "", "und", "@@@"]) check([korean, forced], { ...settings, audioLanguage }, undefined);
        const english = { ...settings, audioLanguage: "eng" };
        check([korean, forced], english, 1);
        check([korean, { ...forced, codec: undefined }], english, undefined);
        check([korean, forced], { ...english, showForced: false }, undefined);
        check([korean, forced], { ...english, showForced: false, signature: forced }, 1);
        check([korean, forced], { ...english, signature: korean }, 0);
        check([korean], { ...settings, audioLanguage: undefined, signature: korean }, 0);
    }
});

test("unnamed saved subtitles need a matching source, format and flags on an untagged film track", () => {
    const unnamed = { ...track, trackId: "unnamed", language: undefined, label: undefined };
    const sig = { ...unnamed, language: "und", codec: "subrip" };
    const others: SubtitleTrack[] = [
        track, { ...unnamed, source: "external" }, { ...unnamed, codec: "ass" }, { ...unnamed, forced: true },
        { ...unnamed, hearingImpaired: true }, { ...unnamed, label: "Commentary" }, { ...unnamed, codec: undefined },
    ];
    for (const signature of [sig, { ...sig, label: "SUBRIP" }]) {
        const preferences = { ...anyLanguage, signature };
        assert.equal(preferredCatalogSubtitle(others, signature), undefined);
        assert.equal(initialSubtitle(auto, others, preferences), undefined);
        assert.equal(preferredCatalogSubtitle([...others, unnamed], signature), unnamed);
        assert.equal(initialSubtitle(auto, [...others, unnamed], preferences), unnamed.trackId);
        assert.equal(initialSubtitle(auto, [{ ...unnamed, unplayable: true }], preferences), undefined);
    }
    const ass = { ...unnamed, codec: "ass" };
    assert.equal(preferredCatalogSubtitle([ass], { ...ass, label: "Class" }), undefined, "a title containing ass is still a title");
    const generated = { ...unnamed, label: "Track 4 (srt)" };
    assert.equal(preferredCatalogSubtitle([{ ...unnamed, label: "Signs" }, generated], sig), generated);
    assert.equal(preferredCatalogSubtitle([track], { ...sig, label: "English" }), undefined, "a label cannot supply a missing language");
    assert.equal(preferredCatalogSubtitle([{ ...track, language: "fr" }], track), undefined, "a shared label cannot change languages");
    assert.equal(preferredCatalogSubtitle([unnamed], { ...sig, codec: undefined }), undefined);
});

test("a saved match prefers its source on equal scores, then the first track in playback order", () => {
    const external: SubtitleTrack = { ...track, source: "external", trackId: "external" };
    const second = { ...track, trackId: "second" };
    const catalog = [track, second, external].map((row, index) => ({ ...row, selectionIndex: index, externalPath: "" }));
    for (const [source, match, index] of [["embedded", track, 1], ["external", external, 0], ["unknown", external, 0]] as const) {
        const signature = { ...track, source };
        const preferences = { ...anyLanguage, signature };
        assert.equal(preferredCatalogSubtitle(catalog, signature)?.trackId, match.trackId);
        assert.equal(startSubtitleTrackId("42", auto, catalog, preferences), `file:42:subtitle:${index}`);
        assert.equal(initialSubtitle(auto, [external, track, second], preferences), match.trackId);
    }
    const better = { ...external, label: "Signs" };
    const signature = { ...track, label: "Signs" };
    assert.equal(initialSubtitle(auto, [track, better], { ...anyLanguage, signature }), better.trackId, "a stronger label match beats source");
    assert.equal(initialSubtitle({ kind: "track", signature: track, saved: true }, [track, second]), track.trackId, "a saved tie never becomes an ambiguous manual pick");
    assert.throws(() => initialSubtitle({ kind: "track", signature: track }, [track, second]));
});

test("a saved choice stays while any matching track can play, and becomes Auto once none can", () => {
    const saved = { kind: "track", signature: track, saved: true } as const;
    const second = { ...track, trackId: "second" };
    assert.deepEqual(playableIntent(saved, [track, second]), saved);
    assert.deepEqual(playableIntent(saved, [{ ...track, unplayable: true }, second]), saved);
    const sidecar = { ...track, source: "external", codec: "srt", label: "Film.en.srt" } as const;
    const planned: SubtitleTrack = { ...track, source: "external", codec: "subrip", label: "English" };
    assert.equal(playableIntent({ kind: "track", signature: sidecar, saved: true }, [planned]).kind, "track", "the plan can name the same track differently");
    assert.deepEqual(playableIntent(saved, [forced]), auto);
    assert.deepEqual(playableIntent(saved, [{ ...track, unplayable: true }]), auto);
});

test("an undetermined language counts as none, also where Intl.Locale leaves it out", t => {
    assert.deepEqual([" UND ", "und", "en_US"].map(language), ["", "", "en-us"]);
    const read = Object.getOwnPropertyDescriptor(Intl.Locale.prototype, "language")!.get!;
    t.mock.getter(Intl.Locale.prototype, "language", function (this: Intl.Locale) {
        const value = read.call(this);
        return value === "und" ? undefined : value;
    });
    assert.deepEqual([" UND ", "und", "en_US"].map(language), ["", "", "en-us"]);
});

test("a saved regional track wins over another region listed first", () => {
    const british = { ...track, trackId: "file:42:subtitle:1", combinedIndex: 1, language: "en-GB" };
    const american = { ...track, trackId: "file:42:subtitle:2", combinedIndex: 2, language: "en-US" };
    assert.equal(preferredCatalogSubtitle([british, american], american), american);
    for (const mode of ["auto", "always"] as const) {
        assert.equal(initialSubtitle({ kind: "auto" }, [british, american], { ...prefs, mode, language: undefined, signature: american }), american.trackId);
    }
});

test("Always on with a preferred language still ranks renderable dialogue before burn-in", () => {
    const bitmap: SubtitleTrack = { ...track, trackId: "file:42:subtitle:13", combinedIndex: 13, codec: "hdmv_pgs_subtitle", delivery: "burn_in_only" };
    const external: SubtitleTrack = { ...track, trackId: "file:42:subtitle:14", combinedIndex: 14, source: "external" };
    assert.equal(initialSubtitle(auto, [bitmap, external], always), external.trackId);
    assert.equal(initialSubtitle(auto, [bitmap], always), bitmap.trackId);
});

const withoutDefault = ({ isDefault: _isDefault, ...track }: CatalogSubtitleTrack): CatalogSubtitleTrack => track;

/** Aladdin (2019) as the S95C and Apple TV list it on PR #525: the 24 rows visible in the captures, all embedded SubRip, Portuguese audio. */
const aladdin: CatalogSubtitleTrack[] = ([
    ["zh-HK", "Hong Kong"], ["zh-Hans", "Simplified"], ["zh-Hant", "Traditional"], ["cs", undefined], ["da", undefined], ["nl", undefined],
    ["fr-CA", "Canadian"], ["fr-FR", "European (SDH)", { hearingImpaired: true }], ["de", undefined], ["el", undefined], ["it", undefined], ["ja", undefined],
    ["ko", undefined], ["nb", undefined], ["pt-BR", "Brazilian"], ["pt-BR", "Brazilian (SDH)", { hearingImpaired: true }], ["pt-PT", "European"],
    ["pt-BR", "Brazilian (Forced)", { forced: true, isDefault: true }], ["pt-PT", "European (Forced)", { forced: true, isDefault: true }],
    ["es-419", "Latin American"], ["es-419", "Latin American (SDH)", { hearingImpaired: true }], ["es-ES", "European"], ["sv", undefined], ["tr", undefined],
] as const).map(([language, label, flags], index) => ({ selectionIndex: index + 3, externalPath: "", source: "embedded" as const, language, codec: "subrip", label, forced: false, hearingImpaired: false, ...flags }));
const aladdinDefaults: SubtitlePreferences = { mode: "auto", language: undefined, audioLanguage: "pt-BR", showForced: true, signature: undefined };

test("without a subtitle language Auto follows Portuguese audio even when the file defaults to another track (Aladdin)", () => {
    assert.equal(startSubtitleTrackId("7", { kind: "auto" }, aladdin, aladdinDefaults), "file:7:subtitle:17", "Brazilian Portuguese matches the audio");
    const europeanDefault = aladdin.map(track => track.label === "Brazilian (Forced)" ? withoutDefault(track) : track);
    assert.equal(startSubtitleTrackId("7", { kind: "auto" }, europeanDefault, aladdinDefaults), "file:7:subtitle:17", "the audio language decides");
    const noDefault = aladdin.map(withoutDefault);
    assert.equal(startSubtitleTrackId("7", { kind: "auto" }, noDefault, aladdinDefaults), "file:7:subtitle:17", "the same track without a default");
    const plain = noDefault.filter(track => !track.forced);
    assert.equal(startSubtitleTrackId("7", { kind: "auto" }, plain, aladdinDefaults), undefined, "nothing default or forced leaves subtitles off");
    const unroutable = aladdin.map(track => track.label === "Brazilian (Forced)" ? { ...track, codec: undefined } : track);
    assert.equal(startSubtitleTrackId("7", { kind: "auto" }, unroutable, aladdinDefaults), "file:7:subtitle:18", "another Portuguese track when the exact match cannot play");
    const external = { ...aladdin[0]!, source: "external" as const, selectionIndex: undefined, externalPath: "Aladdin.en.srt", language: "en", label: "English", isDefault: true as const };
    assert.equal(startSubtitleTrackId("7", { kind: "auto" }, [...aladdin, external], aladdinDefaults), "file:7:subtitle:18", "the external default shifts ordinals but does not replace Portuguese");
});

test("an empty subtitle language also allows forced subtitles in the audio language", () => {
    assert.equal(startSubtitleTrackId("7", { kind: "auto" }, aladdin, { ...aladdinDefaults, language: "" }), "file:7:subtitle:17");
});

test("Auto with a subtitle language the file lacks starts on the first forced track when forced subtitles are on, else the file's default (Apple's last resolver branch)", () => {
    const signs: SubtitleTrack = { ...track, trackId: "file:42:subtitle:1", combinedIndex: 1, label: "Signs", forced: true };
    const secondForced: SubtitleTrack = { ...signs, trackId: "file:42:subtitle:2", combinedIndex: 2, language: "fr" };
    const german: SubtitleTrack = { ...track, trackId: "file:42:subtitle:0", combinedIndex: 0, language: "de", label: "German" };
    const finnish: SubtitlePreferences = { mode: "auto", language: "fi", audioLanguage: "ja", showForced: true, signature: undefined };
    const rows = [german, signs, secondForced];
    assert.equal(initialSubtitle({ kind: "auto" }, rows, finnish, "file:42:subtitle:0"), signs.trackId, "forced beats the file's default, in list order, in any language");
    assert.equal(initialSubtitle({ kind: "auto" }, rows, { ...finnish, mode: "always" }, undefined), signs.trackId, "always takes the same branch");
    assert.equal(initialSubtitle({ kind: "auto" }, rows, { ...finnish, showForced: false }, "file:42:subtitle:0"), "file:42:subtitle:0", "without forced subtitles the file's default stays");
    assert.equal(initialSubtitle({ kind: "auto" }, rows, { ...finnish, showForced: false }, undefined), undefined, "no default leaves subtitles off");
    assert.equal(initialSubtitle({ kind: "auto" }, [german], finnish, undefined), undefined, "no forced row leaves subtitles off");
    assert.equal(initialSubtitle({ kind: "auto" }, [german, { ...signs, unplayable: true }], finnish, undefined), undefined, "a forced row the server cannot deliver is never picked");
    assert.equal(initialSubtitle({ kind: "auto" }, rows, { ...finnish, language: "" }, "file:42:subtitle:0"), undefined, "an empty language is still an explicit no");
    assert.equal(initialSubtitle({ kind: "auto" }, rows, { ...finnish, mode: "off" }, "file:42:subtitle:0"), undefined, "Off keeps its own audio-language forced rule");
    assert.equal(initialSubtitle({ kind: "auto" }, rows, { ...finnish, mode: "always", language: "" }, "file:42:subtitle:0"), undefined, "always with an empty language is an explicit no, forced row or default notwithstanding");
});

test("a start request for a title lacking the subtitle language names the forced track", () => {
    const rows = [
        { selectionIndex: 0, externalPath: "", source: "embedded" as const, language: "de", codec: "srt", label: "German", forced: false, hearingImpaired: false },
        { selectionIndex: 1, externalPath: "", source: "embedded" as const, language: "en", codec: "ass", label: "Signs", forced: true, hearingImpaired: false },
    ];
    const finnish: SubtitlePreferences = { mode: "auto", language: "fi", audioLanguage: "ja", showForced: true, signature: undefined };
    assert.equal(startSubtitleTrackId("42", { kind: "auto" }, rows, finnish), "file:42:subtitle:1");
    assert.equal(startSubtitleTrackId("42", { kind: "auto" }, rows, { ...finnish, showForced: false }), "file:42:subtitle:1", "forced subtitles off still falls to `.noChange`, which takes the default, else a forced row");
    assert.equal(startSubtitleTrackId("42", { kind: "auto" }, rows.slice(0, 1), finnish), undefined, "no default or forced row leaves subtitles off");
});

test("the Details subtitle line reads as Apple's pill: language, SDH and Forced in parentheses, then the format", () => {
    const entry = { label: undefined, language: "pt-BR", codec: "subrip", forced: false, hearingImpaired: false };
    assert.equal(subtitlePillSummary(entry, "Unknown language"), "Portuguese · SRT");
    assert.equal(subtitlePillSummary({ ...entry, forced: true }, "Unknown language"), "Portuguese (Forced) · SRT");
    assert.equal(subtitlePillSummary({ ...entry, hearingImpaired: true, forced: true }, "Unknown language"), "Portuguese (SDH) (Forced) · SRT");
    assert.equal(subtitlePillSummary({ ...entry, label: "Brazilian (Forced)", forced: true }, "Unknown language"), "Portuguese (Forced) · SRT", "a title never repeats the flag or leads the name");
    assert.equal(subtitlePillSummary({ ...entry, language: undefined, label: "Signs & Songs", codec: undefined }, "Unknown language"), "Signs & Songs");
    assert.equal(subtitlePillSummary({ ...entry, language: undefined, label: undefined }, "Unknown language"), "Unknown language · SRT");
});

// silo-apple 5856f438, PlaybackPrefsResolver.swift: a commentary transcribes the commentary, not the film.
const sdh: SubtitleTrack = { ...track, trackId: "file:42:subtitle:20", combinedIndex: 20, label: "SDH", hearingImpaired: true };
const commentary: SubtitleTrack = { ...track, trackId: "file:42:subtitle:21", combinedIndex: 21, label: "Commentary with the director" };
const auto = { kind: "auto" } as const;
const always: SubtitlePreferences = { ...prefs, mode: "always", showForced: false };
const anyLanguage: SubtitlePreferences = { ...always, language: undefined };
const saved = (label: string | undefined, from: SubtitleTrack = track) => ({ source: from.source, language: from.language, codec: from.codec, label, forced: from.forced, hearingImpaired: from.hearingImpaired });

test("a commentary title is a word starting with comment, and the French word for how is not one", () => {
    for (const title of ["Commentary", "commentaire", "COMMENTS", "Director's Commentary", "English (Commentary)", "Commentaire du réalisateur", "Movie.commentary.en.srt"]) assert.equal(titleIndicatesCommentary(title), true, title);
    for (const title of [undefined, "", "English", "Comment", "Comment tuer son boss.fr", "Et comment ?", "Uncommented"]) assert.equal(titleIndicatesCommentary(title), false, String(title));
});

test("Auto picks SDH before a commentary in the wanted language, before start and from the plan", () => {
    for (const rows of [[sdh, commentary], [commentary, sdh]]) {
        for (const preferences of [prefs, always, anyLanguage]) assert.equal(initialSubtitle(auto, rows, preferences), preferences.language ? sdh.trackId : undefined, `${preferences.mode} ${preferences.language}`);
        const catalog = rows.map((row, index): CatalogSubtitleTrack => ({ ...saved(row.label, row), selectionIndex: index, externalPath: "" }));
        assert.equal(startSubtitleTrackId("42", auto, catalog, prefs), `file:42:subtitle:${rows.indexOf(sdh)}`);
    }
});

test("every other track in the language comes before a commentary", () => {
    const others: [string, SubtitleTrack][] = [
        ["external", { ...track, trackId: "other", source: "external" }],
        ["burn-in dialogue", { ...track, trackId: "other", delivery: "burn_in_only" }],
        ["burn-in SDH", { ...sdh, trackId: "other", delivery: "burn_in_only" }],
        ["regional variant", { ...track, trackId: "other", language: "en-GB" }],
        ["forced only", { ...forced, trackId: "other" }],
    ];
    for (const [name, other] of others) for (const preferences of [prefs, always, anyLanguage, { ...anyLanguage, showForced: true }]) {
        assert.equal(initialSubtitle(auto, [commentary, other], preferences), preferences.language ? other.trackId : undefined, `${name}, ${preferences.mode} ${preferences.language}`);
    }
    const forcedCommentary = { ...commentary, forced: true };
    assert.equal(initialSubtitle(auto, [forcedCommentary, forced], { ...prefs, audioLanguage: "en" }), forced.trackId, "the forced pick for matching audio");
    const french = { ...track, trackId: "file:42:subtitle:22", language: "fr", label: "Comment tuer son boss.fr", source: "external" as const };
    assert.equal(initialSubtitle(auto, [french, { ...forced, language: "fr" }, { ...commentary, language: "fr", label: "Commentaire du réalisateur" }], { ...always, language: "fr" }), french.trackId);
});

test("a commentary is still used when it is alone in the language or the viewer picks it", () => {
    const french = { ...track, trackId: "file:42:subtitle:22", language: "fr", label: "French" };
    for (const preferences of [prefs, always]) assert.equal(initialSubtitle(auto, [french, commentary], preferences), commentary.trackId);
    assert.equal(initialSubtitle(auto, [{ ...sdh, unplayable: true }, commentary], prefs), commentary.trackId, "a track the server cannot deliver is not suitable");
    assert.equal(initialSubtitle(auto, [commentary], anyLanguage), undefined, "no language means no unsaved commentary either");
    assert.equal(initialSubtitle({ kind: "track", signature: commentary }, [track, sdh, commentary]), commentary.trackId);
});

test("a saved normal choice never moves to a commentary on the next episode", () => {
    for (const label of ["English", undefined, ""]) for (const base of [always, anyLanguage, { ...prefs, language: undefined, showForced: false }]) {
        const preferences = { ...base, signature: saved(label) };
        const name = `${label}, ${base.mode} ${base.language}`;
        assert.equal(initialSubtitle(auto, [commentary, sdh], preferences), sdh.trackId, name);
        assert.equal(preferredCatalogSubtitle([commentary, sdh], preferences.signature), sdh, name);
        assert.equal(preferredCatalogSubtitle([commentary], preferences.signature), undefined, name);
    }
    assert.equal(preferredCatalogSubtitle([{ ...commentary, label: "English Commentary" }], saved("English")), undefined);
    assert.equal(initialSubtitle(auto, [commentary], { ...always, signature: saved("English") }), commentary.trackId, "ordinary Auto still uses a lone commentary");
    assert.equal(initialSubtitle(auto, [{ ...track, label: undefined }, commentary], { ...anyLanguage, signature: saved(undefined) }), track.trackId, "an unlabelled choice is not ambiguous beside a commentary");
});

test("a saved commentary choice stays on commentary, and without one follows ordinary Auto", () => {
    const german = { ...commentary, trackId: "file:42:subtitle:23", language: "de" };
    const quiet: SubtitlePreferences = { ...anyLanguage, mode: "auto" };
    for (const label of [commentary.label, "Cast comments"]) {
        const signature = saved(label);
        for (const base of [prefs, always, anyLanguage, quiet]) assert.equal(initialSubtitle(auto, [track, sdh, german, commentary], { ...base, signature }), commentary.trackId, `${label}, ${base.mode} ${base.language}`);
        assert.equal(preferredCatalogSubtitle([track, sdh, german, commentary], signature), commentary);
        assert.equal(preferredCatalogSubtitle([track, sdh, german], signature), undefined);
        for (const base of [prefs, always, anyLanguage]) assert.equal(initialSubtitle(auto, [sdh, german, track], { ...base, signature }), base.language ? track.trackId : undefined, "another language's commentary does not carry the choice");
    }
    const external = { ...sdh, trackId: "file:42:subtitle:24", source: "external" as const };
    assert.equal(initialSubtitle(auto, [external, track], { ...always, signature: { ...saved("Commentary"), source: "external" } }), track.trackId, "the commentary's other traits do not rank dialogue");
    assert.equal(initialSubtitle(auto, [track, commentary], { ...always, language: "", signature: saved("Cast comments") }), commentary.trackId, "an empty language allows the saved commentary");
});

const french: SubtitleTrack = { ...track, source: "external", trackId: "fr", label: "French", language: "fra" };
const signs = { ...french, trackId: "fr-forced", forced: true };
const fallback = { ...prefs, fallbackLanguage: "fr-CA" };

test("watch preferences read the optional fallback language and reject a malformed field", () => {
    const body = { content_id: "movie:1", versions: [{ file_id: "42" }] };
    const decode = (value: unknown) => decodeSubtitlePreferences({ ...body, effective_subtitle_fallback_language: value }, "movie:1", "42", undefined);
    assert.equal(decode("fr-CA").fallbackLanguage, "fr-CA");
    assert.throws(() => decode(42), /effective_subtitle_fallback_language/);
});

test("Details keeps a fallback language sent without any other subtitle choice", () => {
    const item = fixture("get_catalog_item_ok");
    for (const field of ["mode", "language", "fallback_language"]) delete item[`effective_subtitle_${field}`];
    delete item.effective_show_forced_subtitles;
    delete item.effective_subtitle_track_signature;
    assert.equal(decodeItemDetail(item).versions[0]?.effectiveSubtitle, undefined);
    assert.equal(decodeItemDetail({ ...item, effective_subtitle_fallback_language: "fr" }).versions[0]?.effectiveSubtitle?.fallbackLanguage, "fr");
});

for (const mode of ["auto", "always"] as const) test(`${mode} uses full fallback subtitles only when no preferred dialogue or saved forced choice can play`, () => {
    const settings = { ...fallback, mode };
    for (const other of [[], [forced], [{ ...track, unplayable: true }], [{ ...track, codec: undefined }]]) {
        for (const hearingImpaired of [true, false]) {
            const rows = [...other, signs, { ...french, hearingImpaired }];
            assert.equal(initialSubtitle(auto, rows, settings, "default"), french.trackId);
        }
    }
    assert.equal(initialSubtitle(auto, [signs, forced], settings), forced.trackId);
    assert.equal(initialSubtitle(auto, [signs], { ...settings, showForced: false }), signs.trackId);
    assert.equal(initialSubtitle(auto, [forced, { ...french, unplayable: true }], settings), forced.trackId);
    assert.equal(initialSubtitle(auto, [forced, french, sdh], settings), sdh.trackId);
    assert.equal(initialSubtitle(auto, [forced, french, track], { ...settings, signature: forced }), forced.trackId);
    assert.equal(initialSubtitle(auto, [forced, french], { ...settings, signature: { ...forced, codec: "ass" } }), french.trackId);
    assert.equal(initialSubtitle(auto, [forced, french], { ...settings, signature: { ...forced, label: "Other" } }), french.trackId);
    assert.equal(initialSubtitle(auto, [forced, french], { ...settings, signature: track }), french.trackId);
    assert.equal(initialSubtitle(auto, [forced, french], { ...settings, signature: forced }), forced.trackId);
    assert.equal(initialSubtitle(auto, [track, sdh, french], { ...settings, signature: sdh }), sdh.trackId);
    const unrelated = { ...track, language: "it", label: "Italian" };
    assert.equal(initialSubtitle(auto, [unrelated, french], { ...settings, signature: unrelated }), unrelated.trackId, "the viewer's own pick wins in any language");
    assert.equal(initialSubtitle(auto, [unrelated, french], settings), french.trackId);
    for (const pick of [track, unrelated]) {
        const preferences = { ...settings, signature: { ...pick, label: "Renamed" } };
        assert.equal(savedSubtitle([pick, french], preferences), pick);
        assert.deepEqual(playableIntent({ kind: "track", signature: pick, saved: true }, [pick, french], preferences), { kind: "track", signature: pick, saved: true });
    }
    for (const pick of [{ ...unrelated, trackId: "it-forced", forced: true }, signs]) {
        for (const showForced of [true, false]) {
            const preferences = { ...settings, showForced, signature: pick };
            assert.equal(savedSubtitle([pick, french], preferences), pick, "an exact saved forced pick wins in any language");
            assert.equal(initialSubtitle(auto, [pick, french], preferences), pick.trackId);
            assert.equal(initialSubtitle(auto, [pick], preferences), pick.trackId);
        }
        assert.equal(savedSubtitle([pick, french], { ...settings, signature: { ...pick, label: "Other" } }), undefined);
    }
    assert.equal(initialSubtitle(auto, [unrelated], { ...settings, showForced: false }, "current"), "current");
});

test("a similar forced track gives way only when full fallback dialogue will play", () => {
    const other = { ...forced, label: "Other" };
    const italian = { ...other, trackId: "it-forced", language: "it" };
    for (const mode of ["auto", "always"] as const) for (const showForced of [true, false]) {
        const base = { ...fallback, mode, showForced };
        for (const similar of [other, italian]) {
            const settings = { ...base, signature: { ...similar, label: "Signs" } };
            for (const rows of [[similar, track, french], [similar], [similar, { ...french, unplayable: true }]]) {
                assert.equal(savedSubtitle(rows, settings), similar);
                assert.equal(initialSubtitle(auto, rows, settings), similar.trackId);
            }
            assert.equal(savedSubtitle([similar, french], settings), undefined);
            assert.equal(initialSubtitle(auto, [similar, french], settings), french.trackId);
            for (const audioLanguage of ["eng", "fr-FR"]) {
                const expected = mode === "auto" ? similar.trackId : french.trackId;
                assert.equal(initialSubtitle(auto, [similar, french], { ...settings, audioLanguage }), expected, audioLanguage);
            }
        }
    }
});

test("Details keeps a forced pick in the fallback language that only resembles the saved one", () => {
    const settings = { ...fallback, mode: "always" as const, signature: { ...signs, label: "Signs", language: "fr" } };
    const other = { ...signs, label: "Other" };
    assert.equal(detailsSubtitle([other, french], settings), other);
    const intent = playableIntent({ kind: "track", signature: other, saved: true }, [other, french], settings);
    assert.deepEqual(intent, { kind: "track", signature: other, saved: true });
    assert.equal(initialSubtitle(intent, [other, french], settings), other.trackId);
    assert.equal(initialSubtitle(auto, [other, french], settings), french.trackId, "a start without Details uses the full track");
    const english = { ...settings, signature: { ...forced, label: "Signs" } };
    assert.equal(detailsSubtitle([forced, french], english), undefined);
    assert.equal(detailsSubtitle([other], { ...settings, signature: undefined }), undefined);
});

test("Auto suppresses the default when the audio already matches the fallback, unless preferred subtitles exist", () => {
    const matching = { ...fallback, audioLanguage: "fr-FR" };
    assert.equal(initialSubtitle(auto, [french], matching, french.trackId), undefined);
    assert.equal(initialSubtitle(auto, [french, signs], matching), signs.trackId);
    assert.equal(initialSubtitle(auto, [french, signs], { ...matching, showForced: false }, french.trackId), undefined);
    assert.equal(initialSubtitle(auto, [french, forced, signs], matching), forced.trackId);
    assert.equal(initialSubtitle(auto, [track, french, signs], matching), track.trackId);
    assert.equal(initialSubtitle(auto, [french, signs], { ...matching, mode: "always" }), french.trackId);
    assert.equal(initialSubtitle(auto, [forced, french], { ...fallback, audioLanguage: "eng" }), forced.trackId);
    assert.equal(initialSubtitle(auto, [french], { ...fallback, mode: "off" }), undefined);
    assert.equal(initialSubtitle({ kind: "off" }, [french], fallback), undefined);
    assert.equal(initialSubtitle({ kind: "track", signature: forced }, [forced, french], fallback), forced.trackId);
});

test("no second language applies to an unset or equivalent pair", () => {
    for (const value of ["", "  ", " und ", "original", "x-silo-original", "en-GB", "eng", "@@@"]) {
        assert.equal(initialSubtitle(auto, [french], { ...fallback, fallbackLanguage: value }, "current"), "current", value);
    }
    for (const value of [undefined, "", "und", "original", "x-silo-original"]) {
        const base = { ...prefs, language: value };
        assert.equal(initialSubtitle(auto, [french], { ...base, fallbackLanguage: "fr" }, "current"), initialSubtitle(auto, [french], base, "current"), value);
    }
});

test("a saved SDH pick prefers its source, then known tracks, then downloads, ahead of burn-in and commentary", () => {
    const external = { ...french, label: "French (CC)" };
    const embedded = { ...sdh, language: "fr" };
    const downloaded: SubtitleTrack = { ...embedded, trackId: "download", source: "downloaded" };
    const last = [{ ...commentary, language: "fr" }, { ...embedded, delivery: "burn_in_only" as const }];
    const settings = { ...fallback, signature: { ...track, label: "English SDH", source: "external" as const } };
    assert.equal(initialSubtitle(auto, [...last, downloaded, embedded, external, french], settings), external.trackId);
    assert.equal(initialSubtitle(auto, [...last, downloaded, embedded], settings), embedded.trackId);
    assert.equal(initialSubtitle(auto, [...last, downloaded], settings), downloaded.trackId);
    assert.equal(initialSubtitle(auto, last, settings), embedded.trackId);
    assert.equal(initialSubtitle(auto, [external, embedded], { ...fallback, signature: sdh }), embedded.trackId);
});

test("fallback before start respects combined order, unknown audio, downloads and bitmap burn-in", () => {
    const rows = decodeCatalogSubtitles({ subtitle_tracks: [
        { language: "en" }, { language: "fr", codec: "pgs" }, { external: true, language: "fr", codec: "srt" },
    ] }, "version");
    assert.equal(startSubtitleTrackId("42", auto, rows, fallback), "file:42:subtitle:0");
    assert.equal(startSubtitleTrackId("42", auto, rows, { ...fallback, audioLanguage: undefined }), undefined);
    assert.equal(startSubtitleTrackId("42", auto, rows, { ...fallback, signature: { ...sdh, source: "downloaded" } }), undefined);
});

test("a saved forced pick lost between Details and the plan does not promote a different forced track", () => {
    const intent = { kind: "track", signature: forced, saved: true } as const;
    const plan = [{ ...forced, label: "Other signs" }, french];
    const preferences = { ...fallback, signature: forced };
    const playable = playableIntent(intent, plan, preferences);
    assert.equal(initialSubtitle(playable, plan, preferences), french.trackId);
});

test("a saved forced track keeps its exact source before accepting a compatible tag or changed source", () => {
    const external = { ...forced, source: "external" as const, trackId: "external" };
    const settings = { ...fallback, signature: forced };
    assert.equal(initialSubtitle(auto, [external, forced, french], settings), forced.trackId);
    const regional = { ...settings, signature: { ...forced, language: "en-US" } };
    assert.equal(initialSubtitle(auto, [external, french], regional), external.trackId);
    assert.equal(initialSubtitle(auto, [{ ...external, language: "en-GB" }, french], regional), french.trackId);
});

test("a saved SDH choice with no source prefers embedded fallback subtitles", () => {
    const external = { ...french, language: "fr-CA", hearingImpaired: true };
    const embedded = { ...sdh, language: "fr" };
    assert.equal(initialSubtitle(auto, [external, embedded], { ...fallback, signature: { ...sdh, source: "unknown" } }), embedded.trackId);
});
