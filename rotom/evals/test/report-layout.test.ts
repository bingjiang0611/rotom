import { describe, expect, test } from "vitest";
import { labelCount } from "../src/report-layout.ts";

describe("labelCount", () => {
	test("counts a short bold label that opens a line of text", () => {
		expect(labelCount("**验证：** 已跑 npm test，12 通过。")).toBe(1);
	});

	test("counts a bold label alone on its line", () => {
		expect(labelCount("**Verification:**\n\n- ran npm test")).toBe(1);
	});

	test("counts markdown headings", () => {
		expect(labelCount("## What changed\n\n- one file\n\n### Verification\n\n- ok")).toBe(2);
	});

	test("ignores a bold sentence that is not a label", () => {
		expect(labelCount("**原因已确认：`package.json` 声明了 left-pad，但锁文件没有条目，所以 npm ci 失败。**")).toBe(0);
	});

	test("ignores numbered-list bold text", () => {
		expect(labelCount("1. **验证：** ran the suite")).toBe(0);
	});
});
