import { expect, it } from "vitest";
import { renderChange, showCount, showLatency } from "../src/context-table.ts";
import { timing } from "../src/context-report.ts";

it("identifies missing receipts, true zeroes and changes in percentage points", () => {
	expect(showCount(null, null)).toBe("未知");
	expect(showCount(null, 0)).toContain("未知");
	expect(showCount(0, null)).toBe("0");
	expect(renderChange(0, 1)).toBe("+1");
	expect(renderChange(100, 80)).toBe("−20 (−20%)");
	expect(renderChange(0.4, 0.44, true)).toBe("+4 pp");
	expect(renderChange(0.4, null, true)).toBe("未知");
});

it("only gives P95 with enough samples and never fabricates a first visible token", () => {
	expect(showLatency(timing([null]))).toBe("未知");
	expect(showLatency(timing([1, 2, 3]))).toContain("2 [1–3]");
	expect(showLatency(timing([1, 2, 3]))).not.toContain("P95");
	expect(showLatency(timing(Array.from({ length: 20 }, (_, i) => i + 1)))).toContain("P95 19");
});
