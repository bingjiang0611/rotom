import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PROVIDER_METADATA_EVENT } from "./trace-schema.ts";
import { runtimeVersionAttributes } from "./model-metadata.ts";
import { toolSurfaceMetrics } from "./tool-metadata.ts";
import { LocalTraceWriterV1, TraceFanoutV1, localTracePathForSessionFile, type TraceSinkV1 } from "./trace-writer.ts";
import { LangfuseExporterV1, langfuseConfigFromEnvironment } from "./langfuse-export.ts";
import { LocalTraceRecorderV1 } from "./trace-recorder.ts";
import {
	FRICTION_TOOL_NAME,
	createFrictionToolDefinition,
	extractModelMetadata,
	observabilityEnabledByEnvironment,
	shouldEnableFrictionTool,
	type FrictionSessionState,
} from "./friction.ts";

export function createObservabilityExtensionV1() {
	return function observabilityExtension(pi: ExtensionAPI): void {
		let recorder: LocalTraceRecorderV1 | undefined;
		let writer: TraceSinkV1 | undefined;
		let localWriter: LocalTraceWriterV1 | undefined;
		let exporter: LangfuseExporterV1 | undefined;
		let unavailableReason = "session-not-started";
		let frictionToolRegistered = false;
		let frictionDeactivated = false;
		let frictionState: FrictionSessionState = { enabled: false };

		const syncFrictionTool = (ctx: ExtensionContext) => {
			if (shouldEnableFrictionTool(ctx, process.env)) {
				frictionState = {
					enabled: true,
					sessionId: ctx.sessionManager.getSessionId(),
					model: extractModelMetadata(ctx.model),
				};
				if (!frictionToolRegistered && typeof pi.registerTool === "function") {
					pi.registerTool(createFrictionToolDefinition(() => frictionState) as Parameters<ExtensionAPI["registerTool"]>[0]);
					frictionToolRegistered = true;
					frictionDeactivated = false;
				} else if (frictionDeactivated && typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function") {
					const active = pi.getActiveTools();
					if (!active.includes(FRICTION_TOOL_NAME)) pi.setActiveTools([...active, FRICTION_TOOL_NAME]);
					frictionDeactivated = false;
				}
				return;
			}
			frictionState = { enabled: false };
			if (frictionToolRegistered && typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function") {
				const active = pi.getActiveTools();
				if (active.includes(FRICTION_TOOL_NAME)) {
					pi.setActiveTools(active.filter((name) => name !== FRICTION_TOOL_NAME));
					frictionDeactivated = true;
				}
			}
		};

		pi.registerCommand("trace", {
			description: "Show the current metadata trace paths and write status",
			async handler(_args, ctx) {
				await writer?.flush();
				const local = localWriter
					? `Local metadata trace: ${localWriter.path}\nrecords=${localWriter.recordsWritten} dropped=${localWriter.recordsDropped} healthy=${localWriter.healthy}`
					: `Local metadata trace unavailable: ${unavailableReason}`;
				const remote = exporter
					? `Langfuse export ${exporter.config.baseUrl}: spans=${exporter.spansExported} dropped=${exporter.spansDropped} failed_requests=${exporter.requestsFailed} healthy=${exporter.healthy}`
					: "Langfuse export: off (LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY not both set)";
				ctx.ui.notify(`${local}\n${remote}`, writer?.healthy === false ? "warning" : "info");
			},
		});

		pi.events.on(PROVIDER_METADATA_EVENT, (metadata) => recorder?.providerMetadata(metadata));

		pi.on("session_start", async (event, ctx) => {
			if (recorder) await recorder.shutdown("reload");
			recorder = undefined;
			writer = undefined;
			localWriter = undefined;
			exporter = undefined;
			syncFrictionTool(ctx);
			if (!observabilityEnabledByEnvironment()) { unavailableReason = "disabled-by-ROTOM_OBSERVABILITY"; return; }
			const sessionFile = ctx.sessionManager.getSessionFile();
			const sinks: TraceSinkV1[] = [];
			if (sessionFile) {
				localWriter = new LocalTraceWriterV1(localTracePathForSessionFile(sessionFile));
				sinks.push(localWriter);
			}
			const langfuse = langfuseConfigFromEnvironment();
			if (langfuse) {
				exporter = new LangfuseExporterV1(langfuse);
				sinks.push(exporter);
			}
			if (!sinks.length) { unavailableReason = "ephemeral-session"; return; }
			writer = sinks.length === 1 ? sinks[0] : new TraceFanoutV1(sinks);
			recorder = new LocalTraceRecorderV1(writer, ctx.sessionManager.getSessionId(), {
				"pi.session.start_reason": event.reason,
				"pi.session.mode": ctx.mode,
				...runtimeVersionAttributes(),
			});
			unavailableReason = "available";
		});
		pi.on("before_agent_start", (event, ctx) => recorder?.beforeAgentStart(event, ctx));
		pi.on("agent_start", (_event, ctx) => recorder?.agentStart(ctx));
		pi.on("turn_start", (event, ctx) => recorder?.turnStart(event, ctx));
		pi.on("before_provider_headers", (_event, ctx) => {
			if (recorder) recorder.providerStart(ctx, toolSurfaceMetrics(pi));
		});
		pi.on("after_provider_response", (event) => recorder?.providerResponse(event.status));
		pi.on("message_update", (event) => recorder?.messageUpdate(event));
		pi.on("message_end", (event, ctx) => recorder?.messageEnd(event.message, ctx));
		pi.on("tool_execution_start", (event, ctx) => recorder?.toolStart(event, ctx));
		pi.on("tool_execution_update", (event) => recorder?.toolUpdate(event));
		pi.on("tool_execution_end", (event) => recorder?.toolEnd(event));
		pi.on("turn_end", (event) => recorder?.turnEnd(event));
		pi.on("agent_end", (event) => recorder?.agentEnd(event));
		pi.on("agent_settled", () => recorder?.settled());
		pi.on("session_before_compact", (event) => recorder?.compactionStart(event));
		pi.on("session_compact", (event) => recorder?.compactionEnd(event, false));
		pi.on("session_compact_failed", (event) => recorder?.compactionEnd(event, true));
		pi.on("session_shutdown", async (event) => {
			frictionState = { enabled: false };
			await recorder?.shutdown(event.reason);
			recorder = undefined;
		});
	};
}

export default createObservabilityExtensionV1();
