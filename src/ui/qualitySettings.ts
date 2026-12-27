// ApplePlaybackQuality.formatBitrate at silo-apple 2ef3a171.
import { localizeNumerals } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";

/** Maximum Bitrate picker and row. Null and non-positive caps are "No limit". */
export function bitrateLabel(kbps: number | null): string {
    if (kbps === null || kbps <= 0) return translate("settings.noLimit");
    // Apple keeps the unit in English and writes only the number in the language's digits.
    if (kbps >= 1000) {
        const mbps = kbps / 1000;
        return localizeNumerals(Math.trunc(mbps) === mbps ? `${mbps} Mbps` : `${mbps.toFixed(1)} Mbps`);
    }
    return localizeNumerals(`${kbps} kbps`);
}

/** The manifest's title and option labels for `playback.buffering_quality_mode` (BufferingQualityMode.swift:26-32, SettingsViewModel.swift:85-87). */
export const bufferingQualityTitle = (): string => translate("settings.bufferingQuality.title");
export const bufferingQualityModes = (): readonly (readonly [string, string])[] => [
    ["never", translate("settings.bufferingQuality.never")], ["ask", translate("settings.bufferingQuality.ask")], ["always", translate("settings.bufferingQuality.always")],
];
