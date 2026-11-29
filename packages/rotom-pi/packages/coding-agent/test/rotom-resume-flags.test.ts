import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { userResumeFlags } from "../src/main.ts";

// The rotom launcher puts the product's --extension/--skill arguments in front of the user's. A terminal
// resumes a session by running `rotom ...`, and the launcher adds them again.
describe("resume flags behind a launcher", () => {
	const launcherArgs = ["--extension", "/product/extensions/a", "--skill", "/product/skills/b"];

	it("repeats only the flags the user typed", () => {
		const args = [...launcherArgs, "--tools", "read,bash", "-e", "./mine.ts", "--model", "x/y"];
		expect(userResumeFlags(args, parseArgs(args), launcherArgs.length)).toEqual([
			"--tools",
			"read,bash",
			"-e",
			"./mine.ts",
		]);
	});

	it("repeats nothing when the user typed no such flag", () => {
		expect(userResumeFlags(launcherArgs, parseArgs(launcherArgs), launcherArgs.length)).toEqual([]);
	});

	it("keeps every flag without a launcher", () => {
		const args = ["--extension", "./mine.ts", "--no-skills"];
		expect(userResumeFlags(args, parseArgs(args), undefined)).toEqual(args);
		expect(userResumeFlags(args, parseArgs(args), 0)).toEqual(args);
	});

	it("rejects a count that does not fit the arguments", () => {
		expect(() => userResumeFlags(launcherArgs, parseArgs(launcherArgs), launcherArgs.length + 1)).toThrow(
			"Invalid launcherArgCount",
		);
		expect(() => userResumeFlags(launcherArgs, parseArgs(launcherArgs), 1.5)).toThrow("Invalid launcherArgCount");
	});
});
