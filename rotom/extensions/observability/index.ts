import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { OBSERVABILITY_UNAVAILABLE_ENTRY, OBSERVABILITY_UNAVAILABLE_SCHEMA, PROVIDER_METADATA_EVENT } from "./trace-schema.ts";
import { runtimeVersionAttributes } from "./model-metadata.ts";
import { toolSurfaceMetrics } from "./tool-metadata.ts";
import { LocalTraceWriterV1, localTracePathForSessionFile } from "./trace-writer.ts";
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
		let writer: LocalTraceWriterV1 | undefined;
		let unavailableReason = "session-not-started";
		let unavailableMarkerKey: string | undefined;
		let frictionToolRegistered = false;
		let frictionDeactivated = false;
		let frictionState: FrictionSessionState = { enabled: false };

		// A skipped trace used to be invisible in the session itself. Record one compact,
		// path-free marker so harvest can explain the missing trace. Calling appendEntry on
		// an ephemeral (--no-session) session only updates in-memory session state; this
		// code never creates or touches a session file.
		const noteUnavailable = (ctx: ExtensionContext, reason: string) => {
			unavailableReason = reason;
			// ROTOM_OBSERVABILITY=0 disables all observability disk writes, including this marker.
			if (!observabilityEnabledByEnvironment()) return;
			const sessionId = typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined;
			const key = `${sessionId ?? ""}\u0000${reason}`;
			if (unavailableMarkerKey === key) return;
			try {
				if (typeof pi.appendEntry !== "function") return;
				pi.appendEntry(OBSERVABILITY_UNAVAILABLE_ENTRY, {
					schema: OBSERVABILITY_UNAVAILABLE_SCHEMA,
					reason,
					timestamp: new Date().toISOString(),
				});
				unavailableMarkerKey = key;
			} catch {
				// Observability stays passive: a failed marker must never break the session.
			}
		};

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
			description: "Show the current local metadata trace path and write status",
			async handler(_args, ctx) {
				await writer?.flush();
				const message = writer
					? `Local metadata trace: ${writer.path}\nrecords=${writer.recordsWritten} dropped=${writer.recordsDropped} healthy=${writer.healthy}`
					: `Local metadata trace unavailable: ${unavailableReason}`;
				ctx.ui.notify(message, writer?.healthy === false ? "warning" : "info");
			},
		});

		let isBackgroundSummary = () => false;
		pi.events.on(PROVIDER_METADATA_EVENT, (metadata) => {
			if (!isBackgroundSummary()) recorder?.providerMetadata(metadata);
		});

		pi.on("session_start", async (event, ctx) => {
			if (recorder) await recorder.shutdown("reload");
			recorder = undefined;
			writer = undefined;
			syncFrictionTool(ctx);
			if (!observabilityEnabledByEnvironment()) { noteUnavailable(ctx, "disabled-by-ROTOM_OBSERVABILITY"); return; }
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile) { noteUnavailable(ctx, "ephemeral-session"); return; }
			writer = new LocalTraceWriterV1(localTracePathForSessionFile(sessionFile));
			recorder = new LocalTraceRecorderV1(writer, ctx.sessionManager.getSessionId(), {
				"pi.session.start_reason": event.reason,
				"pi.session.mode": ctx.mode,
				...runtimeVersionAttributes(),
			});
			// Recorder construction queues the first span; flushing here surfaces a writer
			// open error at start instead of leaving a silently dead trace for the session.
			await writer.flush();
			if (!writer.healthy) {
				const deadWriter = writer;
				recorder = undefined;
				writer = undefined;
				await deadWriter.close().catch(() => undefined);
				noteUnavailable(ctx, "trace-writer-open-failed");
				return;
			}
			unavailableReason = "available";
		});
		pi.on("before_agent_start", (event, ctx) => recorder?.beforeAgentStart(event, ctx));
		pi.on("agent_start", (_event, ctx) => recorder?.agentStart(ctx));
		pi.on("turn_start", (event, ctx) => recorder?.turnStart(event, ctx));
		pi.on("session_compaction_precompute", (event) => {
			isBackgroundSummary = event.isBackgroundRequest;
			if (recorder) event.observe?.(recorder.compaction.observer());
			return true;
		});
		pi.on("before_provider_headers", (_event, ctx) => {
			if (recorder && !isBackgroundSummary()) recorder.providerStart(ctx, toolSurfaceMetrics(pi));
		});
		pi.on("after_provider_response", (event) => {
			if (!isBackgroundSummary()) recorder?.providerResponse(event.status);
		});
		pi.on("message_update", (event) => recorder?.messageUpdate(event));
		pi.on("message_end", (event, ctx) => recorder?.messageEnd(event.message, ctx));
		pi.on("tool_execution_start", (event, ctx) => recorder?.toolStart(event, ctx));
		pi.on("tool_execution_update", (event) => recorder?.toolUpdate(event));
		pi.on("tool_execution_end", (event) => recorder?.toolEnd(event));
		pi.on("turn_end", (event) => recorder?.turnEnd(event));
		pi.on("agent_end", (event) => recorder?.agentEnd(event));
		pi.on("agent_settled", () => recorder?.settled());
		pi.on("session_before_compact", (event) => recorder?.compactionStart(event));
		pi.on("session_compact", (event) => recorder?.compactionEnd(event, "compacted"));
		pi.on("session_compact_deferred", (event) => recorder?.compactionEnd(event, "deferred"));
		pi.on("session_compact_failed", (event, ctx) => recorder?.compactionEnd(event, event.aborted ? "cancelled" : "failed", ctx));
		pi.on("session_shutdown", async (event) => {
			frictionState = { enabled: false };
			await recorder?.shutdown(event.reason);
			recorder = undefined;
		});
	};
}

export default createObservabilityExtensionV1();
