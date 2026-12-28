# Translation Catalogs

Run `npm run sync:translations -- <silo-translations-commit-or-tag>` to refresh catalogs (never sync a moving branch). Passing `--languages` deletes unlisted language files.

- Per-language trimming keeps only keys referenced in `src/` (saving ~5 MB in `Auger.wgt`) and is verified by `test/native/settingsStrings.test.ts` and `test/native/translationSync.test.ts`.
- `settings.skipIntervals.footerVideo` comes from `silo-android` because Apple's copy names the Siri Remote.
- The seven subtitle brightness labels use `silo-translations` commit `3d696d6b9b3bb8c4ead58db1d7fb27119dff0582`.
- The Next episode labels and Custom badge use `silo-translations` commit `7e2e802e9abc5fefd91dbd595050f817abf3d63e`. The other messages remain at `SOURCE`.
- The profile editor uses the profile management strings from `silo-translations` commit `b29e46d434ca0082531a7840b00fc96251c30a0f`. Use that commit or a later one for the next full sync.
- The 45 built-in farm labels use the catalog sync at `a8f8f7ba87c16f087d58d1c5fe206f5ab60e1993`, before the audio-language copy changed. Only the new `profiles.farm.*` keys were added.
- The six TV category titles and subtitles, App Language caption, Audio & episodes and Advanced headings, playback reset messages, Secondary Subtitles label and subtitle brightness note come from `silo-apple`’s `Localizable.xcstrings` at `39fedb946d5af37801246083ca9bd50092b3d8b1`. That sync kept Auger’s audio picker and diagnostics wording.
- The redesigned Settings headings, controls, preview, focused help, and Not Interested messages use the same `silo-apple` catalog at `39fedb946d5af37801246083ca9bd50092b3d8b1` across all 22 languages. The row captions for Audiobooks, title art, theme music, spoilers, video quality, buffering and subtitle scope follow `TVSettingsView.caption(for:)` at that pin. This patch leaves `SOURCE` unchanged.
- Live TV’s Guide, On Now and channel player labels come from `silo-apple`’s `Localizable.xcstrings` at `39fedb946d5af37801246083ca9bd50092b3d8b1`. Guide includes search, filters, collection visibility, programme details and the counts of channels and short programmes. The player and cards add Channels, Go to live, Next, New, Premiere, Live, Nothing scheduled and the programme time range in all 22 languages. The range uses `{start}` and `{end}`, and Next uses `{title}`. This patch leaves `SOURCE` unchanged.
- The audio picker uses `settingsManifest.playback.audio_language.unsetLabel` and `settings.noPreference` from `silo-translations` commit `6514c3816659d3d7185950ce5b8aa151e693b471` in all 22 languages. The sync includes the Roku key for servers before Settings revision 35. Only these two keys changed. `SOURCE` stays at the last full sync.
- The two `settingsManifest.playback.auto_skip_recap.*` messages match `silo-apple`’s `Localizable.xcstrings` at `19669c80926c989fc8a35d72cfdc89fe954a0feb` in all 22 languages. English already contained both messages. `SOURCE` stays at the last full sync.
