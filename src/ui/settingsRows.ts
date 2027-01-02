import { APPEARANCE_KEY, BRIGHTNESS_KEY, ADVISORY_KEY, BUFFERING_MODE_KEY, CHANNEL_LOGOS_KEY, METADATA_KEY, INTRO_SKIP_KEY, RECAP_SKIP_KEY, CREDITS_SKIP_KEY } from "../contracts/v2/settingsRows.ts";
import { percentText } from "../i18n/format.ts";
import { translate, type MessageKey } from "../i18n/translate.ts";
import { bufferingQualityModes, bufferingQualityTitle } from "./qualitySettings.ts";
import { CARD_PRESENTATION_KEY, LIVE_BUFFER_CHOICES, LIVE_BUFFER_KEY, type SettingValue, type SettingsKey } from "../contracts/v2/settings.ts";
import { DEFAULT_APPEARANCE } from "../contracts/v2/subtitles.ts";
import { STYLES } from "../player/subtitleAppearance.ts";
import type { SettingsState } from "./settingsState.ts";

export type Choice = readonly [SettingValue, string];
/** Drawn in QUALITY, under Maximum Bitrate, not with the episode rows. */
export const BUFFERING_ROW_ID = "buffering-mode";
/** Drawn in its own Live TV section, above the episode rows. */
export const CHANNEL_LOGOS_ROW_ID = "channel-logos";
export interface SettingsRow {
    readonly id: string;
    readonly title: string;
    readonly key: SettingsKey;
    readonly member?: string;
    readonly choices: readonly Choice[];
    readonly stepValue?: SettingValue;
    readonly valueLabel?: string;
    readonly resetLabel?: string | undefined;
}

export function liveBufferRow(state: SettingsState, defaultSeconds: number | undefined): SettingsRow | undefined {
    const effective = state.effective.get(LIVE_BUFFER_KEY);
    if (defaultSeconds === undefined || state.scope(LIVE_BUFFER_KEY) !== "profile_device" || typeof effective?.value !== "number") return;
    const label = (seconds: number) => seconds === 0 ? translate("settings.liveBuffer.automatic") : translate("settings.liveBuffer.extra", { seconds });
    const choices = new Set<number>(LIVE_BUFFER_CHOICES);
    if (effective.source === "profile_device") choices.add(effective.value);
    const inherited = effective.source === "default" ? translate("settings.liveBuffer.serverDefault", { value: label(defaultSeconds) }) : undefined;
    return {
        id: "live-buffer", key: LIVE_BUFFER_KEY, title: translate("settings.liveBuffer.title"),
        stepValue: effective.source === "default" ? defaultSeconds : effective.value,
        valueLabel: inherited ?? label(effective.value), resetLabel: inherited,
        choices: [...choices].sort((a, b) => a - b).map(seconds => [seconds, label(seconds)]),
    };
}

const onOff = (): readonly Choice[] => [[true, translate("settings.on")], [false, translate("settings.off")]];
const colors = (): readonly Choice[] => [["#ffffff", translate("player.subtitles.color.white")], ["#facc15", translate("player.subtitles.color.yellow")], ["#22c55e", translate("player.subtitles.color.green")], ["#06b6d4", translate("player.subtitles.color.cyan")], ["#d946ef", translate("player.subtitles.color.magenta")], ["#ef4444", translate("player.subtitles.color.red")], ["#3b82f6", translate("player.subtitles.color.blue")], ["#9ca3af", translate("player.subtitles.color.gray")], ["#000000", translate("player.subtitles.color.black")]];
const backgrounds = (): readonly Choice[] => [["#000000", translate("player.subtitles.color.black")], ["#374151", translate("player.subtitles.color.darkGrayTitleCase")], ["#1e3a5f", translate("player.subtitles.color.navy")], ["#7f1d1d", translate("player.subtitles.color.darkRedTitleCase")], ["#14532d", translate("player.subtitles.color.darkGreenTitleCase")]];
const appearance = (member: string, title: MessageKey, values: readonly Choice[]): SettingsRow => ({ id: `appearance-${member}`, title: translate(title), key: APPEARANCE_KEY, member, choices: values });

export function settingsRows(category: string, state: SettingsState, customColors?: ReadonlyMap<string, string>): readonly SettingsRow[] {
    const rows: readonly SettingsRow[] = category === "general" ? [
        { id: "metadata-language", title: translate("settings.control.metadataLanguage"), key: METADATA_KEY, choices: [[null, translate("settingsManifest.catalog.metadata_language.unsetLabel")], ...state.definitions.find(def => def.key === METADATA_KEY)?.options.map(option => [option.value, option.label] as const) ?? []] },
    ] : category === "appearance" ? [
        { id: "advisory-age", title: translate("settings.general.showAdvisoryAge"), key: ADVISORY_KEY, choices: onOff() },
        { id: "poster-size", title: translate("settings.cards.posterSize"), key: CARD_PRESENTATION_KEY, member: "poster_size", choices: [["compact", translate("settings.cards.size.compact")], ["standard", translate("settings.cards.size.standard")], ["large", translate("settings.cards.size.large")]] },
    ] : category === "playback" ? [
        { id: BUFFERING_ROW_ID, title: bufferingQualityTitle(), key: BUFFERING_MODE_KEY, choices: bufferingQualityModes() },
        { id: CHANNEL_LOGOS_ROW_ID, title: translate("settingsManifest.tv.on_screen_logos.label"), key: CHANNEL_LOGOS_KEY, choices: onOff() },
        { id: "skip-intros", title: translate("settings.control.intros"), key: INTRO_SKIP_KEY, choices: [["never", translate("settings.introSkip.never")], ["ask", translate("settings.introSkip.ask")], ["always", translate("settings.introSkip.always")]] },
        { id: "skip-recaps", title: translate("settingsManifest.playback.auto_skip_recap.label"), key: RECAP_SKIP_KEY, choices: onOff() },
        { id: "skip-credits", title: translate("settings.control.credits"), key: CREDITS_SKIP_KEY, choices: onOff() },
    ] : category === "subtitles" ? [
        appearance("fontSize", "settings.subtitles.fontSize", [["small", translate("player.subtitles.size.small")], ["medium", translate("player.subtitles.size.medium")], ["large", translate("player.subtitles.size.large")], ["xlarge", translate("player.subtitles.size.xLarge")], ["xxlarge", translate("player.subtitles.size.xxLarge")]]),
        appearance("fontFamily", "settings.subtitles.fontFamily", [["sans-serif", translate("player.subtitles.font.sansSerif")], ["serif", translate("player.subtitles.font.serif")], ["monospace", translate("player.subtitles.font.monospace")]]),
        appearance("fontColor", "settings.subtitles.fontColor", colors()),
        appearance("textOpacity", "settings.subtitles.textOpacity", Array.from({ length: 20 }, (_, index) => [(index + 1) * 5, percentText((index + 1) * 5)])),
        appearance("backgroundStyle", "settings.subtitles.backgroundStyle", STYLES.map(([id, key]) => [id, translate(key)] as const)),
        appearance("backgroundOpacity", "settings.subtitles.backgroundOpacity", Array.from({ length: 21 }, (_, index) => [index * 5, percentText(index * 5)])),
        appearance("backgroundColor", "settings.subtitles.backgroundColor", backgrounds()),
        appearance("textOutline", "settings.subtitles.textOutline", onOff()),
        appearance("textOutlineColor", "settings.subtitles.outlineColor", backgrounds()),
        appearance("position", "settings.subtitles.position", [["bottom", translate("player.subtitles.position.bottom")], ["lower-third", translate("player.subtitles.position.lowerThirdTitleCase")], ["top", translate("player.subtitles.position.top")]]),
        ...(["sdr", "hdr"] as const).map((range): SettingsRow => ({
            id: `brightness-${range}`, key: BRIGHTNESS_KEY, member: range,
            title: translate(range === "sdr" ? "settings.subtitles.brightnessSdr" : "settings.subtitles.brightnessHdr"),
            choices: Array.from({ length: 19 }, (_, index) => [(index + 2) * 5, percentText((index + 2) * 5)]),
        })),
    ] : [];
    return rows.filter(row => state.definitions.some(def => def.key === row.key)
        && (row.member !== "textOutlineColor" || rowValue({ ...row, member: "textOutline" }, state) === true)).map(row => {
        const current = rowValue(row, state);
        if (row.member?.endsWith("Color")) {
            const hex = typeof current === "string" ? current : undefined;
            const kept = customColors?.get(row.id);
            const match = hex === undefined ? undefined : row.choices.find(([value]) => value === hex.toLowerCase());
            if (hex !== undefined && !match) return { ...row, choices: [[hex, hex.toUpperCase()] as const, ...row.choices] };
            const choices = match !== undefined && hex !== undefined && match[0] !== hex
                ? row.choices.map(choice => choice === match ? [hex, match[1]] as const : choice)
                : row.choices;
            // TVSettingsSwatchRow (silo-apple b4e4855e, TVSettingsComponents.swift:692-712): keep a saved custom color reachable while trying presets.
            if (kept !== undefined && !choices.some(([value]) => String(value).toLowerCase() === kept.toLowerCase())) {
                return { ...row, choices: [[kept, kept.toUpperCase()] as const, ...choices] };
            }
            return choices === row.choices ? row : { ...row, choices };
        }
        return row;
    });
}

export function rowValue(row: SettingsRow, state: SettingsState): SettingValue {
    const stored = state.stored(row.key);
    const value = row.key === APPEARANCE_KEY || row.key === METADATA_KEY ? stored?.isSet ? stored.value : row.key === APPEARANCE_KEY ? {} : null : state.effective.get(row.key)?.value ?? null;
    if (row.member === undefined) return value;
    const document = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Readonly<Record<string, SettingValue>> : {};
    if (row.key === BRIGHTNESS_KEY) return Number(document[row.member] ?? 100);
    if (row.member === "textOutline" && document.backgroundStyle === "outline") return true;
    return document[row.member] as SettingValue ?? (row.key === APPEARANCE_KEY ? DEFAULT_APPEARANCE[row.member as keyof typeof DEFAULT_APPEARANCE] : "standard");
}

export function rowEdit(row: SettingsRow, value: SettingValue, state: SettingsState): SettingValue {
    if (row.member === undefined) return value;
    const stored = state.stored(row.key);
    const old = stored?.isSet ? stored.value : row.key === APPEARANCE_KEY ? {} : state.effective.get(row.key)?.value;
    const document = old !== null && typeof old === "object" && !Array.isArray(old) ? old as Readonly<Record<string, SettingValue>> : {};
    const next: Record<string, SettingValue> = { ...document, [row.member]: value };
    if (row.key === CARD_PRESENTATION_KEY) next.caption = "title_metadata";
    if (row.member === "textOutline" && value === false && next.backgroundStyle === "outline") next.backgroundStyle = "none";
    if (row.member === "backgroundColor" || (row.member === "backgroundOpacity" && Number(value) > 0)) next.backgroundStyle = "box";
    if ((row.member === "backgroundColor" || (row.member === "backgroundStyle" && value === "box")) && next.backgroundOpacity === 0) next.backgroundOpacity = 75;
    return next;
}
