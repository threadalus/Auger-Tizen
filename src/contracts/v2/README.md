# API v2 Contracts Update Guide

Decoders live in `src/contracts/v2/*.ts`, operations in `src/api/*Operations.ts`, and fixture sync mechanics in `scripts/sync-apiv2-fixtures.sh`.

## `SOURCE` vs retained fixture snapshot

- `SOURCE` and the vendored `fixtures/` snapshot are pinned to `silo-server` commit `6df18e8a37ebd5e79bb9f5f9d55dd62e530da6b7` (`6df18e8a37`); `SOURCE` can sit ahead of `fixtures/` when avoiding unrelated upstream fixture churn.
- `settings_contract_ok.json` and `settings_rows_216.json` are generated from `contracts/settings/v1/manifest.json` (v1, revision 40, SHA-256 `7fee7d23bd01e8ed22104bfe2f770a74203f69856e26272d322bba78cdd5561d`).
- `KEPT` fixtures in `scripts/sync-apiv2-fixtures.sh` bridge newer endpoints until the snapshot advances past them (then move them into `SELECTED`).
- The Live TV viewer operations follow `docs/tv-api.md` at `silo-server` commit `8050e77854ea9c338970dccb3293591790a44186`.
- `get_avatar_catalog_ok.json` has static PNGs. A server with bundled images also supplies signed `image_url` paths.
- Some decoders follow `silo-server` Go handlers directly rather than `openapi.json` (e.g. `watchTogether.ts` from `internal/watchtogether/service.go` and `internal/api/handlers/watch_together.go`; 1–10 ratings from `silo-server` `a78b690f`; episode `episode_number_end` and `spanned_episodes` from `internal/apiv2/catalog_items.go` at `ff0effd07a`, which adds only those optional fields and leaves audio ordinals unchanged).

## Profile title allowances

At the `SOURCE` pin, `internal/apiv2/title_allowances.go:181-200,249-268,303-369` defines the routes. `internal/api/handlers/title_allowances.go:179-206` checks the acting Primary Profile and its PIN proof. All three calls carry that Profile's headers. The path identifies the Profile being edited.

- `GET /capabilities/title-allowances` must return `state: "available"` and `allowed: true`. A missing route (404) or unavailable capability hides the row.
- `GET /profiles/{id}/allowed-titles?limit=50` returns movie and series cards, newest allowance first. Follow `page.next_cursor` while `page.has_more` is true. A page can be short or empty because the Server filters cards by visibility. Collection grants are separate.
- `DELETE /profiles/{id}/allowed-titles/{item_id}` has no body and succeeds only on 204. The OpenAPI operation `disallowTitle` is `natural_idempotent`. Auger sends it once per choice, including across token refresh. Check an uncertain answer by reading the list again.

## Required manual cross-repo audit when advancing `SOURCE`

`openapi.json` does not express audio-track ordinal indexing (`file:{effectiveFile}:audio:{n}`). Whenever `SOURCE` advances, inspect these three `silo-server` files to confirm audio ordinals still match:

1. `internal/catalog/detail.go`
2. `internal/apiv2/catalog_items.go`
3. `internal/api/handlers/playback_v3.go`

Also verify `x-silo-retry-safety` annotations on any new or changed operation (no local `openapi.json` is vendored).
