# API v2 Contracts Update Guide

Decoders live in `src/contracts/v2/*.ts`, operations in `src/api/*Operations.ts`, and fixture sync mechanics in `scripts/sync-apiv2-fixtures.sh`.

## `SOURCE` vs retained fixture snapshot

- `SOURCE` and the vendored `fixtures/` snapshot are pinned to `silo-server` commit `8bce1d6392d414fbc8cec616111c418e60c19bfc` (`8bce1d6392`); `SOURCE` can sit ahead of `fixtures/` when avoiding unrelated upstream fixture churn.
- `settings_contract_ok.json` and `settings_rows_216.json` are generated from `contracts/settings/v1/manifest.json` (v1, revision 39, SHA-256 `84eab10a56248d27e31590222f755a038debcdb64a87f490c7fab8b5d7cbfe1a`).
- `KEPT` fixtures in `scripts/sync-apiv2-fixtures.sh` bridge newer endpoints until the snapshot advances past them (then move them into `SELECTED`).
- The retained Guide, programme, group and hidden collection fixtures come from `silo-server` commit `8050e77854ea9c338970dccb3293591790a44186`. The viewer operations follow its `docs/tv-api.md`.
- `get_avatar_catalog_ok.json` has static PNGs. A server with bundled images also supplies signed `image_url` paths.
- Some decoders follow `silo-server` Go handlers directly rather than `openapi.json` (e.g. `watchTogether.ts` from `internal/watchtogether/service.go` and `internal/api/handlers/watch_together.go`; 1–10 ratings from `silo-server` `a78b690f`; episode `episode_number_end` and `spanned_episodes` from `internal/apiv2/catalog_items.go` at `ff0effd07a`, which adds only those optional fields and leaves audio ordinals unchanged).

## Required manual cross-repo audit when advancing `SOURCE`

`openapi.json` does not express audio-track ordinal indexing (`file:{effectiveFile}:audio:{n}`). Whenever `SOURCE` advances, inspect these three `silo-server` files to confirm audio ordinals still match:

1. `internal/catalog/detail.go`
2. `internal/apiv2/catalog_items.go`
3. `internal/api/handlers/playback_v3.go`

Also verify `x-silo-retry-safety` annotations on any new or changed operation (no local `openapi.json` is vendored).
