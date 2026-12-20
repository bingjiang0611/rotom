import { parseArgs, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { copy } from "./copy.ts";
import { isOpen, readSteps, statuses, TASKLIST_TOOL, tasklistEnabled, titlePattern, type Step } from "./model.ts";
import { listWidget, stepLine, taskCard } from "./ui.ts";

const parameters = Type.Object({ steps: Type.Array(Type.Object({
	title: Type.String({ minLength: 1, maxLength: 64, pattern: titlePattern }),
	status: Type.Unsafe<Step["status"]>({ type: "string", enum: [...statuses] }),
}, { additionalProperties: false }), { maxItems: 12 }) }, { additionalProperties: false });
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
	const display = { mode: "expanded" as "expanded" | "collapsed" };
	const available = () => pi.getActiveTools().includes(TASKLIST_TOOL);
	const view = () => ({ steps, paused: !running && steps.some(step => step.status === "in_progress") });
	const refresh = () => redraw();
	const openCard = async (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui" || !ctx.hasUI || !available() || cardOpen) return;
		cardOpen = true;
		refresh();
		try {
			await ctx.ui.custom<void>((tui, theme, _keys, done) => taskCard(tui, theme, view, mode => {
				if (mode) display.mode = mode;
				done();
			}), { overlay: true, overlayOptions: { width: "85%", margin: 1 } });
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
					const next = readSteps(args);
					if (!next) throw new Error(copy.invalid);
					steps = next;
					showCompleted = true;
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
				return listWidget(theme, () => !cardOpen && available() && steps.length && (showCompleted || steps.some(isOpen)) ? view() : undefined,
					() => { void openCard(ctx).catch(() => ctx.ui.notify(copy.cardError, "error")); }, display);
			});
		}
		restore(ctx);
	});
	pi.on("session_tree", (_event, ctx) => { if (ctx.mode === "tui") restore(ctx); });
	pi.on("agent_start", (_event, ctx) => { if (ctx.mode === "tui") { running = true; refresh(); } });
	pi.on("agent_end", (_event, ctx) => { if (ctx.mode === "tui") { running = false; showCompleted = false; refresh(); } });
	pi.on("message_start", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "user" || !steps.length) return;
		if (++stalePrompts >= 2) { steps = []; refresh(); }
	});
	pi.registerCommand("tasks", { description: copy.command, handler: async (_args, ctx) => openCard(ctx) });
	pi.registerShortcut("alt+t", { description: copy.command, handler: openCard });
}
