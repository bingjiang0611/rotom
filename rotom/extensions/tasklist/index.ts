import { parseArgs, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { copy } from "./copy.ts";
import { attachJobs, CLAIMED_JOBS, readRunningApi, readRunningJobs } from "./link.ts";
import { applyUpdates, isOpen, MAX_STEPS, MAX_TITLE_LENGTH, parseSteps, parseUpdates, readSteps, statuses, TASKLIST_TOOL, tasklistEnabled, type Step } from "./model.ts";
import { listWidget, stepLine, taskCard, taskCardMargin } from "./ui.ts";

const stepSchema = Type.Object({
	title: Type.String({ minLength: 1, maxLength: MAX_TITLE_LENGTH }),
	status: Type.Unsafe<Step["status"]>({ type: "string", enum: [...statuses] }),
}, { additionalProperties: false });
const updateSchema = Type.Object({
	index: Type.Integer({ minimum: 1, maximum: MAX_STEPS, description: "1-based step number to update" }),
	title: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_TITLE_LENGTH, description: "Replacement step title" })),
	status: Type.Optional(Type.Unsafe<Step["status"]>({ type: "string", enum: [...statuses], description: "Replacement status" })),
}, { additionalProperties: false });
const parameters = Type.Object({
	steps: Type.Optional(Type.Array(stepSchema, { maxItems: MAX_STEPS, description: "Full replacement task list. Use [] to clear." })),
	updates: Type.Optional(Type.Array(updateSchema, { minItems: 1, maxItems: MAX_STEPS, description: "Incremental updates to existing steps by 1-based index. Send only changed fields; do not resend the full list." })),
}, { additionalProperties: false });
const empty = { render: () => [], invalidate() {} };

export default function tasklist(pi: ExtensionAPI): void {
	if (!tasklistEnabled()) return;
	// Pi filters allowlists and --exclude-tools on late registration. Its -name modifiers
	// apply to the initial loadout, before this TUI-only tool exists.
	const modifier = parseArgs(process.argv.slice(2)).tools?.findLast(name => name === `-${TASKLIST_TOOL}` || name === `+${TASKLIST_TOOL}`);
	if (modifier === `-${TASKLIST_TOOL}`) return;
	let steps: Step[] = [];
	let running = false;
	let showCompleted = false;
	let stalePrompts = 0;
	let cardOpen = false;
	let registered = false;
	let redraw = () => {};
	let claimed = new Set<string>();
	const claimJobs = (ids: ReadonlySet<string>) => {
		if (ids.size === claimed.size && [...ids].every(id => claimed.has(id))) return;
		claimed = new Set(ids);
		queueMicrotask(() => readRunningApi()?.nudge?.());
	};
	(globalThis as Record<symbol, unknown>)[CLAIMED_JOBS] = () => claimed;
	const display = {
		mode: "expanded" as "expanded" | "collapsed",
		claim: claimJobs,
		openJob: (id: string) => { readRunningApi()?.open?.(id); },
	};
	const available = () => pi.getActiveTools().includes(TASKLIST_TOOL);
	const view = () => {
		const attached = attachJobs(steps, readRunningJobs());
		const live = new Set<number>();
		for (const index of attached.keys()) if (steps[index]?.status === "in_progress") live.add(index);
		return {
			steps,
			paused: !running && steps.some((step, index) => step.status === "in_progress" && !live.has(index)),
			live,
			attached,
		};
	};
	const refresh = () => redraw();
	const openCard = async (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui" || !ctx.hasUI || !available() || cardOpen) return;
		cardOpen = true;
		refresh();
		try {
			await ctx.ui.custom<void>((tui, theme, _keys, done) => taskCard(tui, theme, view, mode => {
				if (mode) display.mode = mode;
				done();
			}), { overlay: true, overlayOptions: { width: "85%", margin: taskCardMargin } });
		} finally {
			cardOpen = false;
			refresh();
		}
	};
	const restore = (ctx: ExtensionContext) => {
		steps = [];
		stalePrompts = 0;
		running = false;
		showCompleted = false;
		for (const entry of ctx.sessionManager.getBranch().slice().reverse()) {
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "user" && ++stalePrompts === 2) break;
			if (message.role !== "toolResult" || message.toolName !== TASKLIST_TOOL || message.isError) continue;
			const saved = readSteps(message.details);
			if (!saved) continue;
			steps = saved;
			showCompleted = saved.length > 0;
			break;
		}
		refresh();
	};

	pi.on("session_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (!registered) {
			// Mode is known only after the host binds the session. Late registration lets Pi apply its native tool policy.
			pi.registerTool({
				name: TASKLIST_TOOL,
				label: copy.title,
				description: copy.description,
				promptGuidelines: [copy.guideline],
				parameters,
				exposure: "model-only",
				// On reload Pi restores previously active late tools from its pending loadout.
				defaultActive: event.reason !== "reload",
				renderShell: "self",
				renderCall: () => empty,
				renderResult(result, { expanded }, theme, { isError }) {
					if (isError) return new Text(result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"), 0, 0);
					if (!expanded) return empty;
					const snapshot = readSteps(result.details);
					return new Text(snapshot?.length ? snapshot.map(step => stepLine(step, theme)).join("\n") : copy.cleared, 0, 0);
				},
				async execute(_id, args, signal, _update, toolCtx) {
					signal?.throwIfAborted();
					if (toolCtx.mode !== "tui" || !available()) throw new Error(copy.unavailable);
					const hasSteps = (args as { steps?: unknown }).steps !== undefined;
					const hasUpdates = (args as { updates?: unknown }).updates !== undefined;
					if (hasSteps === hasUpdates) throw new Error(copy.invalid);
					let next: Step[] | undefined;
					if (hasSteps) {
						next = parseSteps((args as { steps: unknown }).steps);
					} else {
						const updates = parseUpdates((args as { updates: unknown }).updates);
						next = updates ? applyUpdates(steps, updates) : undefined;
					}
					if (!next) throw new Error(copy.invalid);
					steps = next;
					showCompleted = next.length > 0;
					stalePrompts = 0;
					refresh();
					const text = next.length ? copy.updated(next.filter(step => step.status === "done").length, next.length) : copy.cleared;
					return { content: [{ type: "text", text }], details: { steps: next } };
				},
			});
			registered = true;
		}
		if (ctx.hasUI && available()) {
			ctx.ui.setWidget("tasklist", (tui, theme) => {
				redraw = () => tui.requestRender();
				const stop = readRunningApi()?.subscribe?.(() => redraw()) ?? (() => {});
				const widget = listWidget(theme, () => !cardOpen && available() && steps.length && (showCompleted || steps.some(isOpen)) ? view() : undefined,
					() => { void openCard(ctx).catch(() => ctx.ui.notify(copy.cardError, "error")); }, display);
				const dispose = widget.dispose?.bind(widget);
				return Object.assign(widget, { dispose() { stop(); dispose?.(); } });
			});
		}
		restore(ctx);
	});
	pi.on("session_tree", (_event, ctx) => { if (ctx.mode === "tui") restore(ctx); });
	pi.on("agent_start", (_event, ctx) => { if (ctx.mode === "tui") { running = true; refresh(); } });
	pi.on("agent_end", (_event, ctx) => { if (ctx.mode === "tui") { running = false; showCompleted = steps.length > 0; refresh(); } });
	pi.on("message_start", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "user" || !steps.length) return;
		stalePrompts++;
		if (!steps.some(isOpen) || stalePrompts >= 2) { steps = []; showCompleted = false; refresh(); }
	});
	pi.registerCommand("tasks", { description: copy.command, handler: async (_args, ctx) => openCard(ctx) });
	pi.registerShortcut("alt+t", { description: copy.command, handler: openCard });
}
