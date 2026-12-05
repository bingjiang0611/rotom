// Trace and screencast recording state. Bounded on purpose: one recording cannot turn
// into an unbounded native message, and a crashed worker drops it.


export const traceState = { tabId: undefined, startedAt: 0, complete: undefined, stream: undefined };
export const TRACE_CHUNK_BYTES = 1024 * 1024;
export const MAX_TRACE_BYTES = 32 * 1024 * 1024;
export const TRACE_START_CATEGORIES = ["devtools.timeline", "disabled-by-default-devtools.timeline", "blink.user_timing", "loading", "v8.execute"];
// Screencast recording: 2 fps, at most two minutes, and a hard byte budget so one long
// recording cannot turn into an unbounded native message.
export const recordState = { tabId: undefined, startedAt: 0, lastSavedAt: 0, frames: [], bytes: 0, truncated: false, stopped: false, seen: 0 };
export const RECORD_FPS = 2;
export const RECORD_INTERVAL_MS = Math.round(1000 / RECORD_FPS);
export const RECORD_MAX_MS = 120_000;
export const RECORD_MAX_FRAMES = 240;
export const RECORD_MAX_BYTES = 16 * 1024 * 1024;
