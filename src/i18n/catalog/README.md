# Translation Catalogs

Run `npm run sync:translations -- <silo-translations-commit-or-tag>` to refresh catalogs (never sync a moving branch). Passing `--languages` deletes unlisted language files.

- Per-language trimming keeps only keys referenced in `src/` (saving ~5 MB in `Auger.wgt`) and is verified by `test/native/settingsStrings.test.ts` and `test/native/translationSync.test.ts`.
- `settings.skipIntervals.footerVideo` comes from `silo-android` because Apple's copy names the Siri Remote.
- The Next episode labels and Custom badge use `silo-translations` commit `7e2e802e9abc5fefd91dbd595050f817abf3d63e`. The other messages remain at `SOURCE`.
