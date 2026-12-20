# API v2 Contracts Update Guide

Decoders live in `src/contracts/v2/*.ts`, operations in `src/api/*Operations.ts`, and fixture sync mechanics in `scripts/sync-apiv2-fixtures.sh`.

## `SOURCE` vs retained fixture snapshot

- `SOURCE` and the vendored `fixtures/` snapshot are pinned to `silo-server` commit `117e792bf8784d50f7813f7403e4c92d9a92a422` (`117e792bf8`). `SOURCE` can sit ahead of `fixtures/` when avoiding unrelated upstream fixture churn.
- `settings_contract_ok.json` and `settings_rows_216.json` are generated from `contracts/settings/v1/manifest.json` (v1, revision 38, SHA-256 `d433223456b7f1b1e2f67b7b49f426fc9cca614215dd2157503ba96d4da134b6`).
- `KEPT` fixtures in `scripts/sync-apiv2-fixtures.sh` bridge newer endpoints until the snapshot advances past them (then move them into `SELECTED`).
- Some decoders follow `silo-server` Go handlers directly rather than `openapi.json` (e.g. `watchTogether.ts` from `internal/watchtogether/service.go` and `internal/api/handlers/watch_together.go`; 1–10 ratings from `silo-server` `a78b690f`; episode `episode_number_end` and `spanned_episodes` from `internal/apiv2/catalog_items.go` at `ff0effd07a`, which adds only those optional fields and leaves audio ordinals unchanged).

## Required manual cross-repo audit when advancing `SOURCE`

`openapi.json` does not express audio-track ordinal indexing (`file:{effectiveFile}:audio:{n}`). Whenever `SOURCE` advances, inspect these three `silo-server` files to confirm audio ordinals still match:

1. `internal/catalog/detail.go`
2. `internal/apiv2/catalog_items.go`
3. `internal/api/handlers/playback_v3.go`

Also verify `x-silo-retry-safety` annotations on any new or changed operation (no local `openapi.json` is vendored).

### Audit at `117e792bf8`

- `internal/catalog/detail.go` selects the audio index from the file's ordered audio tracks. `internal/apiv2/catalog_items.go` passes the index and track list through as-is. `resolveV3AudioIndex` in `internal/api/handlers/playback_v3.go` reads the ordinal directly and checks it against the file's track count. In `file:{effectiveFile}:audio:{n}`, `n` is the zero-based position in the effective file's audio tracks.
- Comparing `x-silo-retry-safety` in `contracts/api/v2/openapi.json` by HTTP method and path found zero changes across the 1,147 operations shared with the previous snapshot. The 13 new operations include seven GETs without an annotation and six admin overlay mutations. Three mutations are `non_retryable` and three are `natural_idempotent`. Auger calls none of the new operations. [Previous snapshot pin](https://github.com/threadalus/Auger-Tizen/blob/c580e93ba84f05145e4e5455ab0a65a87eb04f37/src/contracts/v2/SOURCE)
