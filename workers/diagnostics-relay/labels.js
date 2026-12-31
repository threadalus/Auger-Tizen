// Fixed display phrases for validated enum values. Titles and bodies both read these.

import { isPublishedCode } from "./contract.js";

export const STAGE_LABELS = {
  capabilities: "Playback capabilities",
  settings: "Playback settings",
  start: "Playback start request",
  subtitles: "Subtitle preferences",
  media_token: "Media token",
  playlist_check: "HLS playlist check",
  avplay_open: "AVPlay open",
  avplay_prepare: "AVPlay prepare",
  avplay_seek: "AVPlay start seek",
  avplay_play: "AVPlay play",
  playing: "During playback",
  recovery: "Recovery replan",
  reconnect: "Reconnect",
  track_change: "Track change",
  quality_change: "Quality change",
  seek_reanchor: "Seek re-anchor",
  progress: "Progress report",
  caption_load: "Subtitle file load",
  audio_switch: "Audio track switch",
  subtitle_switch: "Subtitle track switch",
};

export const OPERATION_LABELS = {
  playback_capabilities: "Playback capabilities",
  playback_defaults: "Playback defaults",
  start_playback: "Start playback",
  subtitle_preferences: "Subtitle preferences",
  media_token: "Media token",
  hls_playlist: "HLS playlist",
  avplay: "AVPlay",
  replan_playback: "Replan playback",
  progress_report: "Progress report",
  subtitle_download: "Subtitle download",
};

export const OUTCOME_LABELS = {
  failed: "Failed",
  refused: "Refused (expected refusal)",
  interrupted: "Interrupted",
  recovered: "Recovered",
};

export const RECOVERY_LABELS = { none: "None attempted", recovered: "Recovered", attempted: "Attempted, not recovered", exhausted: "Exhausted" };

export const DELIVERY_LABELS = {
  original_http: "Direct Play (original HTTP)",
  server_remux_progressive: "Server Remux",
  server_remux_hls: "Server Remux HLS",
  server_transcode_hls: "Server Transcode HLS",
  unknown: "Unknown delivery",
};

export const SCREEN_LABELS = {
  home: "Home",
  details: "Details",
  library: "Library",
  search: "Search",
  person: "Person",
  calendar: "Calendar",
  requests: "Requests",
  audiobook: "Audiobook",
  personal: "Personal",
  watchParty: "Watch Party",
  for_you: "For You",
};

export const CATEGORY_PROBLEM = {
  playback: "a playback problem",
  audio_subtitles: "an audio or subtitle problem",
  buffering: "a buffering or quality problem",
  app_ui: "a navigation problem",
};

const CODE_PHRASES = {
  adaptation_exhausted: "all playback routes exhausted",
  session_expired: "session expired",
  session_missing: "playback session missing",
  adaptation_unavailable: "no playable version",
  client_hls_unsupported: "HLS playback unsupported by client",
  conversion_tool_unavailable: "conversion tool unavailable",
  hdr_transcode_unsupported: "HDR conversion unsupported",
  no_alternate_version: "no alternate version",
  source_metadata_incomplete: "source metadata incomplete",
  source_unavailable: "source unavailable",
  source_unreadable: "source unreadable",
  audio_conversion_unsupported: "audio conversion unsupported",
  video_conversion_unsupported: "video conversion unsupported",
  dv_conversion_unsupported: "Dolby Vision conversion unsupported",
  transcoding_disabled: "transcoding disabled",
  audio_transcoding_disabled: "audio transcoding disabled",
  subtitle_conversion_unsupported: "subtitle conversion unsupported",
  bitrate_policy_unavailable: "no route meets the bitrate limit",
  subtitle_burn_in_source_unsupported: "subtitle burn-in source unsupported",
  subtitle_codec_unsupported: "subtitle codec unsupported",
  subtitle_track_invalid: "subtitle track invalid",
  subtitle_track_unavailable: "subtitle track unavailable",
  subtitle_unavailable_in_version: "subtitle unavailable in this version",
  internal_error: "server internal error",
  subtitle_artifact_unavailable: "subtitle artifact unavailable",
  capacity_unavailable: "playback capacity unavailable",
  local_transcode_disabled: "local transcoding disabled",
  stream_limit_reached: "stream limit reached",
  transcode_limit_reached: "transcode limit reached",
  transcode_start_failed: "transcode start failed",
  transcode_node_unavailable: "transcode node unavailable",
  transcode_node_capability_unavailable: "transcode node capability unavailable",
  track_unavailable: "track unavailable",
  invalid_seek_position: "invalid seek position",
  invalid_replan: "invalid playback replan",
  replacement_required: "replacement required",
  seek_reanchor_route_changed: "seek route changed",
  seek_reanchor_recipe_unavailable: "seek recipe unavailable",
  seek_reanchor_intent_mismatch: "seek intent mismatch",
  seek_failure_recovery_intent_mismatch: "seek recovery intent mismatch",
  policy_denied: "playback denied by policy",
  routing_policy_unsatisfied: "routing policy unsatisfied",
  route_capacity_unavailable: "route capacity unavailable",
  route_capability_unavailable: "route capability unavailable",
  route_preparation_failed: "route preparation failed",
  version_unavailable: "selected version unavailable",
  subtitle_selection_unavailable: "selected subtitles unavailable",
  routes_exhausted: "every route failed",
  no_response: "no response",
  no_answer: "no server answer",
  network_unreachable: "network unreachable",
  hls_playlist_unreadable: "HLS playlist unreadable",
  connection_lost: "connection lost",
  avplay_prepare_failed: "AVPlay prepare failed",
  avplay_open_failed: "AVPlay open failed",
  avplay_play_failed: "AVPlay play failed",
  avplay_resume_seek_failed: "AVPlay resume seek failed",
  avplay_playback_error: "AVPlay playback error",
  avplay_startup_timeout: "AVPlay start timed out",
  startup_timeout: "start timed out",
  terminal_error: "server refused playback",
  playback_session_paused_timeout: "session ended because playback stayed paused too long",
  client_upgrade_required: "Auger update required",
  server_error: "server error",
  installation_changed: "server installation changed",
  revoked: "device access revoked",
  backgrounded: "app backgrounded",
  caption_load_failed: "subtitle file did not load",
  audio_track_switch_failed: "audio track switch failed",
  subtitle_track_switch_failed: "subtitle track switch failed",
};

export const SUBTITLE_DRAWER_LABELS = {
  overlay: "Auger caption overlay",
  avplay: "AVPlay (TV player)",
  burn_in: "Burned into the video by the server",
  none: "Not shown",
};

export const CAPTION_LOAD_LABELS = {
  not_needed: "Not needed (no subtitle file drawn by Auger)",
  loading: "Loading",
  loaded: "Loaded",
  failed: "Failed",
  fallback: "Failed; AVPlay drew the embedded track",
};

export const SWITCH_RESULT_LABELS = {
  pending: "Waiting for the server",
  ok: "Succeeded",
  refused: "Refused (selection unavailable)",
  failed: "Failed",
  recovered: "Failed; AVPlay drew the track instead",
};

/** Phrase for a published code; undefined for codes the relay groups by but does not print. */
export function codePhrase(code) {
  if (!isPublishedCode(code)) return undefined;
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return `HTTP ${http[1]}`;
  return CODE_PHRASES[code] ?? code;
}

/** Table value for a code: published verbatim, otherwise named as unlisted without its text. */
export function codeCell(code) {
  if (code === undefined) return undefined;
  return isPublishedCode(code) ? code : "Unlisted code";
}
