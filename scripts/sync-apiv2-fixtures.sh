#!/usr/bin/env bash
# Vendor the silo-server API v2 contract fixtures this client consumes, at an
# explicit server commit, and record that commit in src/contracts/v2/SOURCE:
#
#   src/contracts/v2/fixtures/*.json           <- contracts/api/v2/fixtures (SELECTED bodies)
#   src/contracts/v2/fixtures/settings_contract_ok.json
#                                              <- contracts/settings/v1/manifest.json
#                                                 (the SETTINGS_KEYS definitions and
#                                                 SETTINGS_OPTION_SETS, in manifest order)
#   src/contracts/v2/fixtures/settings_rows_216.json
#                                              <- the SETTINGS_ROWS_KEYS definitions and
#                                                 SETTINGS_ROWS_OPTION_SETS from that manifest
#
# Every byte comes from `git show <commit>:<path>` in the server repository,
# never from its working tree, so SOURCE always reproduces the vendored files.
# The OpenAPI document is never vendored. Any other *.json in the fixture
# directory is stale and the script deletes it.
#
# Usage: scripts/sync-apiv2-fixtures.sh <server-ref>
#   <server-ref>      any commit-ish the server repository resolves (a full
#                     commit is preferred over a moving branch)
#   SILO_SERVER_REPO  path to a silo-server checkout (required)
#
# Afterwards run npm test: the decoders and fakes read these fixtures.
set -euo pipefail

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <server-ref>   (server repository: \$SILO_SERVER_REPO)" >&2
  exit 2
fi
REF="$1"
SERVER="${SILO_SERVER_REPO:-}"
[ -n "$SERVER" ] || { echo "set SILO_SERVER_REPO to a silo-server checkout" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

CONTRACT="$ROOT/src/contracts/v2"
DEST="$CONTRACT/fixtures"
FIXTURES_SRC="contracts/api/v2/fixtures"
MANIFEST_SRC="contracts/settings/v1/manifest.json"
SETTINGS_FIXTURE="settings_contract_ok"
SETTINGS_ROWS_FIXTURE="settings_rows_216"

# Server fixtures this client's decoders and fakes read.
SELECTED=(
  authentication_required
  cancel_device_login_not_found
  cancel_device_login_ok
  get_catalog_filters_ok
  get_catalog_item_ok
  get_catalog_search_capabilities_ok
  get_device_login_capability_ok
  get_library_collections_ok
  get_library_section_items_ok
  get_profile_section_settings_ok
  get_ratings_capability_ok
  get_system_info_ok
  get_watch_state_ok
  get_watch_trickplay_ok
  list_audiobook_groups_invalid_group_by
  list_audiobook_groups_ok
  list_audiobook_groups_profile_header_required
  list_auth_providers_ok
  list_catalog_item_collections_ok
  list_catalog_item_collections_single_preview
  list_catalog_item_versions_ok
  list_catalog_items_ok
  list_collections_ok
  list_effective_settings_ok
  list_home_sections_ok
  list_library_sections_ok
  list_profile_section_overrides_library_id_required
  list_profile_section_overrides_ok
  list_profiles_ok
  list_season_episodes_ok
  list_section_recipes_ok
  list_series_seasons_ok
  list_series_seasons_without_artwork
  login_account_required
  login_invalid_credentials
  login_ok
  login_password_required
  playback_capability_available
  playback_capability_unconfigured
  playback_installation_changed
  playback_progress_applied
  playback_progress_conflict
  playback_progress_stale
  playback_start_opaque_ids
  playback_stop_completed
  playback_stop_replayed
  poll_device_login_ok
  poll_device_login_opened
  profile_verification_required
  query_catalog_items_ok
  query_catalog_letters_ok
  rate_limited
  refresh_catalog_item_trailers_ok
  refresh_session_ok
  refresh_session_provider_unavailable
  refresh_session_revoked
  replace_profile_section_overrides_null_not_clearable
  request_status_ok
  start_device_login_ok
  token_refresh_required
  user_libraries
  verify_profile_pin_ok
  verify_profile_pin_wrong
  watch_together_capabilities
)

# Fixtures newer than the retained snapshot that are kept until promoted into SELECTED.
# See src/contracts/v2/README.md.
# Live TV at silo-server 8050e77854ea9c338970dccb3293591790a44186.
KEPT=(
  get_avatar_catalog_ok
  tv_capabilities_available
  tv_capabilities_disabled
  tv_channel_read
  tv_channels_list
  tv_guide_block
  tv_guide_page
  tv_guide_offset_change
  tv_groups_list
  tv_collections_list_with_hidden
  tv_program_read
  tv_on_now
  tv_on_now_channel
  tv_tune_on_air
  tv_tune_unavailable
  tv_channels_live_only
  tv_channels_none_allowed
  tv_live_session_channel_not_found
  tv_live_session_heartbeat_unknown
  tv_live_session_not_available
  tv_live_session_ready
  tv_live_session_replaced
  tv_live_session_started
)

# The Settings manifest subset in settings_contract_ok.json (src/contracts/v2/README.md).
SETTINGS_KEYS=(
  ui.disabled_library_ids
  playback.audio_language
  playback.preferred_quality
  playback.max_bitrate_kbps
  player.video_skip_back_seconds
  player.video_skip_forward_seconds
  player.audiobook_skip_back_seconds
  player.audiobook_skip_forward_seconds
  ui.title_art
)
SETTINGS_OPTION_SETS=(
  playback_audio_languages
)
SETTINGS_ROWS_KEYS=(
  playback.subtitle_appearance
  playback.intro_skip_mode
  playback.auto_skip_credits
  playback.auto_play_next
  playback.next_up_prompt_seconds
  catalog.metadata_language
  catalog.show_advisory_age
  ui.card_presentation
)
SETTINGS_ROWS_OPTION_SETS=(
  catalog_metadata_languages
)

command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }
git -C "$SERVER" rev-parse --git-dir >/dev/null 2>&1 \
  || { echo "not a git repository: $SERVER (set SILO_SERVER_REPO)" >&2; exit 1; }
SHA="$(git -C "$SERVER" rev-parse --verify --quiet "$REF^{commit}")" \
  || { echo "server ref $REF does not name a commit in $SERVER" >&2; exit 1; }

show() { git -C "$SERVER" show "$SHA:$1"; }
git -C "$SERVER" cat-file -e "$SHA:$MANIFEST_SRC" 2>/dev/null \
  || { echo "$MANIFEST_SRC does not exist at $SHA" >&2; exit 1; }

published="$(git -C "$SERVER" ls-tree -r --name-only "$SHA" -- "$FIXTURES_SRC/" | sed "s|^$FIXTURES_SRC/||")"
# A here-string, not a pipe: grep -q exits on the first match, and under
# pipefail a writer still filling the pipe would fail the lookup.
is_published() { grep -qxF -- "$1" <<< "$published"; }
in_list() { local needle="$1" n; shift; for n in "$@"; do [ "$n" = "$needle" ] && return 0; done; return 1; }

# Check everything before writing anything, so a refused run leaves the directory as it was.
for name in "${SELECTED[@]}"; do
  is_published "$name.json" || { echo "$FIXTURES_SRC/$name.json does not exist at $SHA" >&2; exit 1; }
done
manifest="$(show "$MANIFEST_SRC")"
settings_subset() {
  local keys="$1" sets="$2" subset found expected
  subset="$(jq --argjson keys "$keys" --argjson sets "$sets" '
    {api_version, revision,
     definitions: [.definitions[] | select(.key as $k | $keys | index($k))],
     option_sets: (.option_sets | with_entries(select(.key as $k | $sets | index($k))))}' <<< "$manifest")"
  # Every key exactly once: a repeated key must not stand in for a missing one.
  found="$(jq -c '[.definitions[].key] | sort' <<< "$subset")"
  expected="$(jq -c 'sort' <<< "$keys")"
  [ "$found" = "$expected" ] \
    || { echo "$MANIFEST_SRC at $SHA does not hold each Settings key exactly once (expected: $expected; found: $found)" >&2; return 1; }
  [ "$(jq -c '.option_sets | keys | sort' <<< "$subset")" = "$(jq -c 'sort' <<< "$sets")" ] \
    || { echo "$MANIFEST_SRC at $SHA lacks one of the Settings option sets" >&2; return 1; }
  printf '%s\n' "$subset"
}
keys_json="$(printf '%s\n' "${SETTINGS_KEYS[@]}" | jq -R . | jq -s .)"
sets_json="$(printf '%s\n' "${SETTINGS_OPTION_SETS[@]}" | jq -R . | jq -s .)"
settings="$(settings_subset "$keys_json" "$sets_json")"
rows_keys_json="$(printf '%s\n' "${SETTINGS_ROWS_KEYS[@]}" | jq -R . | jq -s .)"
rows_sets_json="$(printf '%s\n' "${SETTINGS_ROWS_OPTION_SETS[@]}" | jq -R . | jq -s .)"
rows="$(settings_subset "$rows_keys_json" "$rows_sets_json")"
rows="$(jq 'del(.api_version, .revision)' <<< "$rows")"

# Stage the whole set, then publish it, so a failed read never leaves a mixed fixture set.
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
for name in "${SELECTED[@]}"; do
  show "$FIXTURES_SRC/$name.json" > "$stage/$name.json"
done
printf '%s\n' "$settings" > "$stage/$SETTINGS_FIXTURE.json"
printf '%s\n' "$rows" > "$stage/$SETTINGS_ROWS_FIXTURE.json"

mkdir -p "$DEST"
removed=0
for file in "$DEST"/*.json; do
  [ -e "$file" ] || continue
  name="$(basename "$file" .json)"
  [ "$name" = "$SETTINGS_FIXTURE" ] && continue
  [ "$name" = "$SETTINGS_ROWS_FIXTURE" ] && continue
  in_list "$name" "${SELECTED[@]}" && continue
  in_list "$name" ${KEPT[@]+"${KEPT[@]}"} && continue
  rm "$file"
  echo "removed stale $name.json (not in SELECTED)"
  removed=$((removed + 1))
done
cp "$stage"/*.json "$DEST/"
previous="$(cat "$CONTRACT/SOURCE" 2>/dev/null || true)"
printf '%s\n' "$SHA" > "$CONTRACT/SOURCE"

# Hash the blob itself; a shell variable would drop its trailing newlines.
manifest_sha="$(show "$MANIFEST_SRC" | shasum -a 256 | cut -d' ' -f1)"
revision="$(jq '.revision' <<< "$manifest")"
echo "vendored ${#SELECTED[@]} API v2 fixtures and the Settings subset from $SHA ($REF); removed $removed stale"
echo "Settings manifest revision $revision, SHA-256 $manifest_sha: update src/contracts/v2/README.md if either changed"
if [ -n "$previous" ] && [ "$previous" != "$SHA" ]; then
  stale_docs="$(grep -rlF --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=fixtures -e "$previous" -e "${previous:0:7}" "$ROOT" | grep -v '/SOURCE$' || true)"
  if [ -n "$stale_docs" ]; then
    echo "these files still cite the previous pin ${previous:0:7}; update them:"
    printf '%s\n' "$stale_docs" | sed "s|^$ROOT/|  |"
  fi
fi
