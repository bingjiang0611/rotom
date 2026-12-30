import { expect, it } from "vitest";
import { parseReplay, summarizeCredits } from "../src/cm-replay.ts";
import { trackCmPrefix } from "../src/cm-transport.ts";

it("detects the earliest changed message without storing the request or treating appends as rewrites", () => {
	const next = trackCmPrefix();
	const view = (messages: string[]) => next({ messages, tools: ["private"] });
	expect(view(["a", "private"])).toBeNull();
	expect(view(["a", "private", "c"])).toEqual({ changed: null, header: false });
	expect(view(["a", "packed", "c", "d"])).toEqual({ changed: 1, header: false });
	expect(next({ input: ["a", "packed"], tools: ["changed"] })).toEqual({ changed: 2, header: true });
	expect(next({})).toBeNull();
	expect(view(["a"])).toBeNull();
});

it("requires positive live selection, a fixed route and a single known scenario", () => {
	const args = ["/product", "dfmodel", "triple-recovery", "baseline", "1"];
	expect(() => parseReplay(args, {})).toThrow(/live/i);
	const env = { ROTOM_EVAL_CM_LIVE: "1" };
	expect(parseReplay(args, env)).toMatchObject({ arm: "baseline", route: { provider: "qoder", thinking: "high" } });
	for (const index of [0, 1, 2, 3, 4]) {
		const wrong = args.slice();
		wrong[index] = ["relative", "model", "*", "default", "0"][index];
		expect(() => parseReplay(wrong, env)).toThrow();
	}
	expect(() => parseReplay([...args, "--privileged"], env)).toThrow();
});

it("keeps ambiguous or duplicate credit receipts out of billable totals", () => {
	const good = { version: 1, modelId: "dfmodel", sessionId: "s", requestId: "r", status: "reported", outcome: "complete", credits: 0.5, billable: true };
	const event = (data: unknown) => ({ type: "custom", customType: "qoder-credit-observation-v1", data });
	const rows = [
		event(good),
		event(good),
		event({ ...good, sessionId: "another", requestId: "y" }),
		event({ ...good, requestId: "z", billable: false }),
	];
	expect(summarizeCredits(rows, "s", "dfmodel")).toEqual({ reported: 2, unknown: 0, credits: 0.5, nonBillable: 1 });
	expect(summarizeCredits([...rows, event({ ...good, credits: 0.1 })], "s", "dfmodel")).toMatchObject({ unknown: 1, reported: 1, credits: 0 });
	expect(summarizeCredits([], "s", "dfmodel").credits).toBeNull();
	expect(summarizeCredits([event({ ...good, requestId: "" }), event(good)], "s", "ultimate")).toEqual({
		reported: 0, unknown: 2, credits: null, nonBillable: 0,
	});
});
