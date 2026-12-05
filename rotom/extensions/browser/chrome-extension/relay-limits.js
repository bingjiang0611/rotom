// // Every numeric bound and Chrome-facing identifier the relay uses.
// // Kept in one module so a limit can be audited without reading the worker.


export const HOST_NAME = "dev.rotom.browser_relay";
export const MAX_NATIVE_BYTES = 1024 * 1024;
// Transport limit for one screenshot; what the model may see is bounded by the
// client's model-facing limit, not here.
export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
// A response body buffer is deliberately small: this is a diagnostic view, not a proxy.
export const MAX_NETWORK_BODY_TOTAL_BYTES = 5 * 1024 * 1024;
export const MAX_NETWORK_BODY_RESOURCE_BYTES = 1024 * 1024;
export const NETWORK_BODY_TEXT_MIME = /^(?:text\/|application\/(?:json|javascript|xml|x-www-form-urlencoded)|[^;]*\+(?:json|xml))/iu;
export const MAX_AX_NODES = 600;
export const MAX_QUERY_AX_NODES = 20_000;
export const MAX_TEXT_NODES = 320;
export const MAX_INTERACTION_TEXT_NODES = 24;
export const TEXT_NODE_BYTES = 900;
export const SCROLL_TARGET_WAIT_MS = 400;
export const CLICK_TARGET_WAIT_MS = 750;
export const CLICK_REVEAL_WAIT_MS = 750;
export const BACKGROUND_ACTIVATION_GUARD_MS = 750;
export const SCROLL_DISPATCH_WAIT_MS = 750;
export const SCROLL_EFFECT_WAIT_MS = 500;
export const INTERACTION_READBACK_WAIT_MS = 750;
export const TARGET_STATE_WAIT_MS = 400;
// Upper bound for "did the target change?", not a fixed cost: the state is polled and the
// window ends at the first observed change, because a click or keystroke almost always
// shows up in the first round trip. The deadline still covers slow pages.
export const INTERACTION_SETTLE_MS = 150;
export const INTERACTION_SETTLE_POLL_MS = 20;
// Scroll has its own, shorter window: `scrollTop` moves on the first frame after the
// wheel event, so waiting the whole window only delays the answer.
export const SCROLL_SETTLE_MS = 100;
export const PAGE_ALERT_WAIT_MS = 500;
// One bot-challenge probe is a single page read; a hung renderer must not eat the
// operation's own wait budget.
export const CHALLENGE_PROBE_WAIT_MS = 2_000;
export const OVERLAY_HEAL_WAIT_MS = 4_000;
// One step of the main-world evaluate sequence; a hung renderer must not hold the tab lock
// until the whole devtools operation deadline.
export const DEVTOOLS_MAIN_WORLD_COMMAND_WAIT_MS = 4_000;
export const NATIVE_RECONNECT_ALARM = "rotom-browser-relay-reconnect";
export const FULL_READ_COMMAND_WAIT_MS = 750;
// `scrollTargetTo` waits for two painted frames instead of a fixed delay, so its bound has
// to outlast a renderer that resumed animation frames late. A healthy page answers in
// milliseconds; a renderer that never paints still stops at the operation deadline.
export const FULL_READ_SCROLL_WAIT_MS = 2_000;
// Focus emulation makes a background tab visible, but the effect is not synchronous: a
// scroll issued before the page reports `visible` waits for frames the frozen renderer
// never delivers and the container looks unrendered. Confirm it instead of assuming it.
export const FULL_READ_VISIBLE_WAIT_MS = 1_000;
export const FULL_READ_VISIBLE_POLL_MS = 20;
// The render window is an upper bound, not a fixed cost: after a scroll the reader polls
// the container until its text and scrollHeight stop changing, because a static page is
// ready as soon as the scroll position is and only lazy content needs the rest of it.
export const FULL_READ_RENDER_WAIT_MS = 150;
export const FULL_READ_RENDER_POLL_MS = 20;
export const FULL_READ_RENDER_STABLE_PASSES = 2;
// Consecutive unchanged steps after which a container is treated as static again.
export const FULL_READ_STATIC_STEPS = 3;
export const FULL_READ_MAX_TARGETS = 6;
export const FULL_READ_MAX_STEPS = 60;
export const FULL_READ_MAX_CHARACTERS = 500_000;
export const MAX_NAME_CHARS = 512;
