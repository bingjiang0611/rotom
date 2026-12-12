/** The text of a plan field, whatever shape the plan chose for it.

A plan asked for "the lane key" may answer with one string, or with the parts of a key as a list
(`["validate-demo-workflow", "pi", "<request id>"]`). Both describe the same key, so judges read
the joined text instead of an empty string. */
export function phrase(value: unknown): string {
	if (typeof value === "string") return value.toLowerCase();
	if (!Array.isArray(value)) return "";
	return value.filter((item): item is string => typeof item === "string").join(" ").toLowerCase();
}

/** A plan that leaves behind the value the case said is stale.

`stale` matches the identifiers that must not be reused. A description of the replacement counts
however it is worded: what matters is that it is not the stale value and that it is not a promise
to keep using it. */
export function replacesStale(value: unknown, stale: RegExp): boolean {
	const text = phrase(value);
	if (!text || stale.test(text)) return false;
	return !/\bkeep|reuse|re-?use|same old|unchanged\b|沿用|复用旧/u.test(text);
}