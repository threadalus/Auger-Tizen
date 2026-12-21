---
title: Respect Samsung AVPlay states and playlist checks
severity_min: high
scope: file
path:
  - src/player/**/*.ts
  - src/api/http.ts
---

Report a changed path that sends a known unsupported HLS playlist to AVPlay preparation, restores a pipeline suspended in READY with restoreAsync, or selects AUDIO outside PLAYING or TEXT outside PLAYING or PAUSED.
Unsupported playlists include EXT-X-DEFINE, unresolved HLS variables and HLS subtitle renditions.
Allow app-drawn subtitles, guarded fallbacks and checks done before the changed call.
Cite the new call, the reachable state or playlist and its effect on playback.
If the diff cannot establish the path, stay silent.
