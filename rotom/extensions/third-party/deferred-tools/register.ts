import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const DEFERRED_TOOLS_ENV = "ROTOM_DEFERRED_TOOLS";
export const DEFERRED_DEFAULT_SURFACE_ENV = "ROTOM_DEFERRED_DEFAULT_SURFACE";
export const LEGACY_EXPERIMENTAL_DEFERRED_TOOLS_ENV = "ROTOM_EXPERIMENTAL_DEFERRED_TOOLS";
export const DEFERRED_TOOL_SEARCH_NAME = "search_tools";
export const DEFERRED_TOOL_STATE_ENTRY = "dev-agent-deferred-tools-state";

export const RESIDENT_BROWSER_TOOL_NAMES = [
	"browser_inspect",
	"browser_interact",
	"browser_execute",
] as const;

export const DEFERRED_INITIAL_TOOL_NAMES = [
	"read",
	"bash",
	"edit",
	"write",
	"codemode",
	"ask_user_question",
	...RESIDENT_BROWSER_TOOL_NAMES,
] as const;

export const DEFERRED_TOOL_ROUTING_GUIDELINES = [
	"Deferred tool groups (Computer Use, Computer Use administration, Subagent, Browser Devtools) are available on demand; call search_tools once before using them.",
] as const;

export const DEFERRED_CAPABILITY_GROUPS = [
	{
		id: "computer_use",
		label: "Computer Use",
		aliases: [
			"computer use", "computer_use", "desktop", "desktop automation", "gui", "gui automation",
			"screenshot", "screen automation", "ui automation", "click ui", "accessibility tree",
			"macos app", "native app", "observe_ui", "act_ui", "find_roots", "launch_browser", "cdp browser",
			"桌面操作", "桌面自动化", "屏幕操作", "截屏", "截图", "操作桌面", "操作应用",
			"点按钮", "点击界面", "界面操作", "桌面应用", "辅助功能", "电脑操作", "控制电脑", "独立浏览器",
		],
		toolNames: [
			"find_roots",
			"observe_ui",
			"search_ui",
			"expand_ui",
			"inspect_ui",
			"act_ui",
			"read_text",
			"wait_for",
			"launch_browser",
			"navigate_browser",
			"evaluate_browser",
		],
	},
	{
		id: "computer_use_admin",
		label: "Computer Use administration",
		aliases: ["computer use admin", "computer_use_admin", "app management", "window management", "clipboard", "system surface", "session control", "应用管理", "窗口管理", "剪贴板", "系统界面", "会话控制", "停止 agent"],
		toolNames: ["manage_app", "manage_window", "clipboard", "system_surface", "cu_session"],
	},
	{
		id: "subagent",
		label: "Subagent",
		aliases: ["subagent", "sub-agent", "agent delegation", "opus subagent", "子agent", "子 agent", "子代理", "委派子代理", "评审子代理"],
		toolNames: ["subagent", "subagent_wait", "subagent_supervisor"],
	},
	{
		// Browser devtools stay off the default surface: page code, emulation and tracing
		// are occasional, and ROTOM_BROWSER_DEVTOOLS=0 removes the tool entirely.
		id: "browser",
		label: "Browser Devtools",
		aliases: ["browser devtools", "browser_devtools", "devtools", "evaluate in page", "device emulation", "viewport", "页面执行代码", "设备模拟"],
		toolNames: ["browser_devtools"],
	},
] as const;

/**
 * Tools the default surface must find registered before it applies its first loadout.
 * `browser_devtools` is intentionally absent: its own environment gate can remove it,
 * and that must not skip the whole deferred group.
 */
export const DEFERRED_REQUIRED_TOOL_NAMES = ["subagent", "subagent_wait"] as const;

export type DeferredCapabilityGroupId = (typeof DEFERRED_CAPABILITY_GROUPS)[number]["id"];

type DeferredToolState = {
	v: 1;
	groups: DeferredCapabilityGroupId[];
};

const GROUP_BY_ID = new Map(DEFERRED_CAPABILITY_GROUPS.map((group) => [group.id, group] as const));
const DEFERRED_TOOL_NAMES = new Set(DEFERRED_CAPABILITY_GROUPS.flatMap((group) => [...group.toolNames]));

function normalized(value: string): string {
	return value.normalize("NFKC").trim().toLowerCase();
}

function validGroupId(value: unknown): value is DeferredCapabilityGroupId {
	return typeof value === "string" && GROUP_BY_ID.has(value as DeferredCapabilityGroupId);
}

function restorableStateGroups(value: unknown): DeferredCapabilityGroupId[] | undefined {
	if (!value || typeof value !== "object") return undefined;
	const candidate = value as { v?: unknown; groups?: unknown };
	if (candidate.v !== 1 || !Array.isArray(candidate.groups)) return undefined;
	// A v1 snapshot restores only capabilities this product actually declares.
	// Unknown string IDs (retired or unavailable) cannot activate tools; avoid a
	// registry of private legacy integrations. Malformed records remain ignored.
	if (!candidate.groups.every((id) => typeof id === "string")) return undefined;
	return canonicalGroupIds(candidate.groups.filter(validGroupId));
}

function enabledByEnvironment(value: string | undefined): boolean {
	return value === undefined || !/^(?:0|false|no)$/iu.test(value.trim());
}

export function deferredToolsEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
	const configured = environment[DEFERRED_TOOLS_ENV];
	if (configured !== undefined) return enabledByEnvironment(configured);
	return enabledByEnvironment(environment[LEGACY_EXPERIMENTAL_DEFERRED_TOOLS_ENV]);
}

// Pi 1.4 restores never-mentioned, default-active extension tools on tree navigation.
// Express product deferral at registration, not only by shrinking the first loadout.
export function isDeferredByDefault(name: string, environment: NodeJS.ProcessEnv = process.env): boolean {
	return environment[DEFERRED_DEFAULT_SURFACE_ENV] === "1" && deferredToolsEnabled(environment) && DEFERRED_TOOL_NAMES.has(name);
}

export function matchDeferredCapabilityGroups(query: string, limit = 2): DeferredCapabilityGroupId[] {
	const needle = normalized(query);
	if (!needle) return [];
	const asciiTerms = new Set(needle.split(/[^a-z0-9_-]+/u).filter(Boolean));
	return DEFERRED_CAPABILITY_GROUPS
		.map((group, index) => ({
			group,
			index,
			score: Math.max(needle === normalized(group.label) ? 200 : 0, ...group.aliases.map((alias) => {
				const candidate = normalized(alias);
				const matched = /^[a-z0-9_-]+$/u.test(candidate) ? asciiTerms.has(candidate) : needle.includes(candidate);
				if (!matched) return 0;
				return candidate.length + (needle === candidate ? 100 : 0);
			})),
		}))
		.filter((candidate) => candidate.score > 0)
		.sort((left, right) => right.score - left.score || left.index - right.index)
		.slice(0, Math.max(1, Math.min(3, limit)))
		.map((candidate) => candidate.group.id);
}

function canonicalGroupIds(groups: Iterable<DeferredCapabilityGroupId>): DeferredCapabilityGroupId[] {
	const selected = new Set(groups);
	return DEFERRED_CAPABILITY_GROUPS
		.filter((group) => selected.has(group.id))
		.map((group) => group.id);
}

function restoreGroups(ctx: ExtensionContext): DeferredCapabilityGroupId[] {
	let restored: DeferredCapabilityGroupId[] = [];
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== DEFERRED_TOOL_STATE_ENTRY) continue;
		const groups = restorableStateGroups(entry.data);
		if (groups !== undefined) restored = groups;
	}
	return restored;
}

function toolsForGroups(groups: Iterable<DeferredCapabilityGroupId>, registered: Set<string>): string[] {
	const tools: string[] = [];
	for (const id of groups) {
		const group = GROUP_BY_ID.get(id);
		if (!group) continue;
		for (const name of group.toolNames) if (registered.has(name)) tools.push(name);
	}
	return [...new Set(tools)];
}

function canonicalActiveTools(active: Iterable<string>): string[] {
	const activeNames = [...new Set(active)];
	const nonDeferred = activeNames.filter((name) => !DEFERRED_TOOL_NAMES.has(name));
	const activeDeferred = new Set(activeNames.filter((name) => DEFERRED_TOOL_NAMES.has(name)));
	return [...nonDeferred, ...toolsForGroups(DEFERRED_CAPABILITY_GROUPS.map((group) => group.id), activeDeferred)];
}

export function registerDeferredTools(pi: ExtensionAPI, environment: NodeJS.ProcessEnv = process.env): void {
	if (!deferredToolsEnabled(environment)) return;

	const restoredGroups = new Set<DeferredCapabilityGroupId>();

	pi.registerTool({
		name: DEFERRED_TOOL_SEARCH_NAME,
		label: "Search Tools",
		description: "Search for and activate deferred tool groups: Computer Use (computer_use), Computer Use administration (computer_use_admin), Subagent (subagent), and Browser Devtools (browser_devtools / browser). Supports English and Chinese queries. Browser relay tools (browser_inspect, browser_interact, browser_execute) are already active. Added tools remain active for the session.",
		promptSnippet: "Search and activate deferred tools (Computer Use, Computer Use administration, Subagent, Browser Devtools); browser_inspect, browser_interact and browser_execute are already active",
		promptGuidelines: [...DEFERRED_TOOL_ROUTING_GUIDELINES],
		executionMode: "sequential",
		exposure: "model-only",
		parameters: Type.Object({
			query: Type.String({ minLength: 1, description: "Capability or task to search for; Chinese and English are supported" }),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
		}, { additionalProperties: false }),
		async execute(_toolCallId, params) {
			const matches = matchDeferredCapabilityGroups(params.query, params.limit ?? 2);
			if (matches.length === 0) {
				return {
					content: [{ type: "text", text: `No specialized capability matched: ${params.query}. Available groups: ${DEFERRED_CAPABILITY_GROUPS.map((group) => group.label).join(", ")}.` }],
					details: { matches: [], added: [] },
				};
			}
			const registered = new Set(pi.getAllTools().map((tool) => tool.name));
			const active = pi.getActiveTools();
			const added = toolsForGroups(matches, registered).filter((name) => !active.includes(name));
			if (added.length > 0) pi.setActiveTools(canonicalActiveTools([...active, ...added]));
			const groups = canonicalGroupIds([...restoredGroups, ...matches]);
			restoredGroups.clear();
			for (const id of groups) restoredGroups.add(id);
			pi.appendEntry(DEFERRED_TOOL_STATE_ENTRY, { v: 1, groups } satisfies DeferredToolState);
			return {
				content: [{ type: "text", text: added.length > 0 ? `Loaded specialized tools: ${added.join(", ")}` : `Matching tools already active: ${toolsForGroups(matches, registered).join(", ")}` }],
				details: { matches, added },
			};
		},
	});

	pi.on("session_start", (_event, ctx) => {
		// Only the supported launcher may identify the unfiltered product default.
		// Without this handshake, preserve SDK/runtime and explicit CLI selections.
		if (environment[DEFERRED_DEFAULT_SURFACE_ENV] !== "1") return;
		const allTools = pi.getAllTools();
		const registered = new Set(allTools.map((tool) => tool.name));
		const active = pi.getActiveTools();
		const required = [...DEFERRED_INITIAL_TOOL_NAMES, DEFERRED_TOOL_SEARCH_NAME, ...DEFERRED_REQUIRED_TOOL_NAMES];
		// Native defaults start the whole deferred group inactive. A partially active
		// group instead indicates a narrower caller selection; preserve that policy.
		const hasActiveDeferredTools = active.some((name) => DEFERRED_TOOL_NAMES.has(name));
		const missing = required.filter((name) => !registered.has(name) || ((!DEFERRED_TOOL_NAMES.has(name) || hasActiveDeferredTools) && !active.includes(name)));
		if (missing.length > 0) {
			const warning = `Deferred tool loading skipped; required tools unavailable: ${missing.join(", ")}`;
			if (ctx.hasUI) ctx.ui.notify(warning, "warning");
			else process.emitWarning(warning, { code: "ROTOM_DEFERRED_PRECONDITION" });
			return;
		}

		restoredGroups.clear();
		for (const id of restoreGroups(ctx)) restoredGroups.add(id);
		const restoredTools = toolsForGroups(canonicalGroupIds(restoredGroups), registered);
		// A replacement/reload derives capability state only from its selected branch,
		// not the outgoing live loadout (which may include abandoned discoveries).
		const initial = active.filter((name) => !DEFERRED_TOOL_NAMES.has(name));
		pi.setActiveTools(canonicalActiveTools([...initial, ...restoredTools]));
	});

	pi.on("session_tree", () => {
		// Pi restores the selected branch's loadout first. Discovery is additive in
		// this live session, but must not be journaled onto the newly selected branch.
		if (restoredGroups.size === 0) return;
		const registered = new Set(pi.getAllTools().map((tool) => tool.name));
		pi.setActiveTools(canonicalActiveTools([...pi.getActiveTools(), ...toolsForGroups(restoredGroups, registered)]));
	});
}
