import { resetCapabilitiesCache } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, vi } from "vitest";

import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { registerToolExecutionComponentBashTests } from "./tool-execution-component-bash.ts";
import { registerToolExecutionComponentContentTests } from "./tool-execution-component-content.ts";
import { registerToolExecutionComponentRendererParityTests } from "./tool-execution-component-renderers.ts";

describe("ToolExecutionComponent parity", () => {
	beforeAll(() => {
		initTheme("dark");
	});
	afterEach(() => {
		resetCapabilitiesCache();
		vi.useRealTimers();
	});

	registerToolExecutionComponentRendererParityTests();
	registerToolExecutionComponentBashTests();
	registerToolExecutionComponentContentTests();
});
