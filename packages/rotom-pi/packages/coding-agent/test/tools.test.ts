import { describe } from "vitest";
import { registerBashToolExecutionCases } from "./tools-cases-bash-execution.ts";
import { registerBashToolTransportCases } from "./tools-cases-bash-transport.ts";
import { registerToolCwdResolutionCases } from "./tools-cases-cwd.ts";
import { registerEditToolCases } from "./tools-cases-edit.ts";
import { registerEditToolCrlfHandlingCases } from "./tools-cases-edit-crlf.ts";
import { registerEditToolFuzzyMatchingCases } from "./tools-cases-edit-fuzzy.ts";
import { registerFindToolCases } from "./tools-cases-find.ts";
import { registerGrepToolCases } from "./tools-cases-grep.ts";
import { registerLsToolCases } from "./tools-cases-ls.ts";
import { registerToolPathProbeCases } from "./tools-cases-paths-custom.ts";
import { registerToolUnicodePathCases } from "./tools-cases-paths-unicode.ts";
import { registerReadToolCases } from "./tools-cases-read.ts";
import { registerWriteToolCases } from "./tools-cases-write.ts";

describe("Coding Agent Tools", () => {
	registerReadToolCases();
	registerWriteToolCases();
	registerEditToolCases();
	registerBashToolExecutionCases();
	registerBashToolTransportCases();
	registerGrepToolCases();
	registerFindToolCases();
	registerLsToolCases();
});

registerToolUnicodePathCases();
registerToolPathProbeCases();
registerToolCwdResolutionCases();
registerEditToolFuzzyMatchingCases();
registerEditToolCrlfHandlingCases();
