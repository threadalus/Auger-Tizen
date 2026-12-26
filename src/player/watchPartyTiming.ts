// Shared Watch Party timing and drift thresholds. Keeping these independent from the sync
// state machine lets the catch-up state own its classes without importing sync back.

export const IN_PLACE_SEEK_SECONDS = 1;
export const DEADBAND_SECONDS = 0.4;
export const HOST_SEEK_SECONDS = 2;
export const STOPPED_SEEK_SECONDS = 1;
export const IN_PLACE_MAX_LEAD_SECONDS = HOST_SEEK_SECONDS;
export const IN_PLACE_MIN_INTERVAL_MS = 1000;
export const IN_PLACE_MAX_INTERVAL_MS = 16000;

export const RELOAD_MIN_INTERVAL_MS = 10000;
export const RELOAD_MAX_INTERVAL_MS = 60000;
export const RELOAD_STALE_AFTER_MS = 30000;
export const RELOAD_MAX_LEAD_SECONDS = 10;
export const RELOAD_LANDING_WINDOW_SECONDS = 2;

export const STALL_GRACE_MS = 2000;
export const HELD_SEEK_MATCH_SECONDS = 1;
