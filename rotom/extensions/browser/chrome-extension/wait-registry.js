// Pending human waits, in one place, so the toolbar can see them.
//
// A wait is owned by the operation that started it, but two other parts of the worker need to
// know about it: the badge (to say `WAIT`), and a one-click reclaim, which must be able to stop
// a wait that is no longer wanted. Keeping the registry neutral avoids a cycle between the
// human-wait module and the badge module.

const pendingWaits = new Map();
let notify = () => undefined;

/** One listener only: the badge. A second waiter would compete over the icon. */
export function setPendingWaitListenerV1(listener) {
	notify = typeof listener === "function" ? listener : () => undefined;
}

/** Register a wait for `tabId`; `cancel` ends it the same way an abandoned page would. */
export function registerPendingWaitV1(tabId, cancel) {
	pendingWaits.set(tabId, cancel);
	notify();
	return () => unregisterPendingWaitV1(tabId);
}

export function unregisterPendingWaitV1(tabId) {
	const had = pendingWaits.delete(tabId);
	if (had) notify();
	return had;
}

/** End a wait from outside: the person took the tab back, so the decision is `cancelled`. */
export function cancelPendingWaitV1(tabId) {
	const cancel = pendingWaits.get(tabId);
	pendingWaits.delete(tabId);
	if (cancel === undefined) return false;
	notify();
	try { cancel(); }
	catch { /* a wait that already settled is not an error */ }
	return true;
}

export function pendingWaitTabIdsV1() {
	return [...pendingWaits.keys()];
}