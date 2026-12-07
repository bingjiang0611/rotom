import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Relay-first fallback is product composition: the standalone Computer Use
// component does not know whether Rotom's Chrome Relay exists.
const PERMISSION_FAILURE = /Accessibility|Screen Recording|setup is incomplete|permissions? for its helper app/iu;
const PERMISSION_FAILURE_HINT = "macOS 的授权记录可能绑定在旧 helper 签名上（开关看着是开的也仍然拒绝）。不要重试同一个调用，直接让用户运行 /computer-setup（终端等价命令：rotom helper setup）：它会清理失效记录、打开辅助功能与屏幕录制页面并核对结果。";

/** Add the recovery hint only where it applies, so unrelated errors keep their own message. */
function withPermissionHint(execute: (...args: any[]) => unknown) {
	return async function (this: unknown, ...args: any[]) {
		try {
			return await execute.apply(this, args);
		} catch (error) {
			if (error instanceof Error && PERMISSION_FAILURE.test(error.message) && !error.message.includes("/computer-setup")) {
				error.message = `${error.message}\n${PERMISSION_FAILURE_HINT}`;
			}
			throw error;
		}
	};
}

export function computerUseRecoveryApi(pi: ExtensionAPI): ExtensionAPI {
	return new Proxy(pi, {
		get(target, property, receiver) {
			if (property === "registerTool") return (definition: Parameters<ExtensionAPI["registerTool"]>[0]) => {
				const guarded = { ...definition, execute: withPermissionHint(definition.execute) };
				if (definition.name === "launch_browser") return target.registerTool({
					...guarded,
					description: "Fallback only after Chrome Relay is unavailable: launch an isolated CDP browser without existing Chrome login state.",
					promptSnippet: "Fallback browser launch after Relay unavailability; does not inherit Chrome login state.",
					promptGuidelines: [...(definition.promptGuidelines ?? []),
						"Use browser_inspect/browser_interact first when available. Call launch_browser only after an explicit pre-dispatch Relay-unavailable error permits fallback; tell the user the isolated browser has no existing Chrome cookies/login. Login pages, empty results, stale refs, timeout, unknown, cancellation or protocol/permission errors are not fallback reasons. Never replay writes across browsers or retry an unknown launch. After fallback use its fresh CDP stateId with observe_ui/navigate_browser/evaluate_browser/act_ui, not Relay refs."],
				});
				return target.registerTool(guarded);
			};
			const value = Reflect.get(target, property, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}