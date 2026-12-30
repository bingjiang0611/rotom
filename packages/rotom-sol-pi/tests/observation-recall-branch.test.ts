import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { rm, writeFile } from "node:fs/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { observationPath } from "../src/sol-pi/extensions/observation-pack/observation.ts";
import { runtimeRoot } from "../src/sol-pi/runtime-paths.ts";
import { FakeSessionManager, fakeContext, fakeToolContext } from "./helpers.ts";
import { observationId, observationPackPi, recallPage, repeatPastThreshold, resultText, roots, sessionRoot, toolResult } from "./observation-pack-fixture.ts";

afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it.each(["sibling", "hidden", "edited", "changed bytes", "compacted"])(
	"validates the active source and all archived bytes on every page after %s", async (change) => {
		const dir = await sessionRoot();
		const manager = SessionManager.create(dir, dir);
		const ctx = fakeContext(dir, { sessionManager: manager });
		const pi = observationPackPi();
		const root = manager.appendMessage({ role: "user", content: "inspect file", timestamp: 1 });
		const body = "row\n".repeat(6400);
		const original = toolResult(body);
		const source = manager.appendMessage(original);
		const id = observationId(original);
		await pi.emitContext([original], ctx);
		const first = await recallPage(pi, id, 0, ctx);
		expect(first.details.eof).toBe(false);
		if (change === "sibling") manager.branch(root);
		if (change === "hidden") manager.appendContextEdit(source, null);
		if (change === "edited") manager.appendContextEdit(source, { content: [{ type: "text", text: "replacement" }] });
		if (change === "changed bytes") await writeFile(observationPath(runtimeRoot(ctx), id), body.slice(0, -1) + "!");
		if (change === "compacted") manager.appendCompaction("Inspect the file", manager.appendMessage(first), 12000);
		const next = recallPage(observationPackPi(), id, first.details.nextOffset, ctx);
		if (change === "compacted") expect(resultText(await next)).toContain("row\nrow\n");
		else await expect(next).rejects.toThrow(/observation/i);
	},
);

describe("in-place observation projection", () => {
	it("keeps mid-conversation system messages in place while packing", async () => {
		const sessionDir = await sessionRoot();
		const pi = observationPackPi();
		const body = `system order\n${repeatPastThreshold("packed line\n")}`;
		const system = (content: string): AgentMessage =>
			({ role: "system", content, timestamp: 1 }) as unknown as AgentMessage;
		const assistant = (text: string): AgentMessage =>
			({ role: "assistant", content: [{ type: "text", text }], timestamp: 1 }) as unknown as AgentMessage;
		const conversation: AgentMessage[] = [
			system("prompt"),
			{ role: "user", content: "go", timestamp: 1 },
			toolResult(body),
			assistant("first"),
			system("tool declaration delta"),
			{ role: "user", content: "again", timestamp: 1 },
			assistant("second"),
		];

		const manager = new FakeSessionManager([], "session-a", sessionDir);
		for (const message of conversation) manager.appendMessage(message);
		const projected = await pi.emitContext(conversation, fakeContext(manager));

		expect(projected.map((message) => message.role)).toEqual(conversation.map((message) => message.role));
		expect(projected[0]).toEqual(conversation[0]);
		expect(projected[4]).toEqual(conversation[4]);
		const placeholder = resultText(projected[2]!);
		expect(placeholder).toMatch(/^\[large tool result replaced/u);
		expect(resultText(conversation[2]!)).toBe(body);

		const id = placeholder.match(/id: (obs_[a-f0-9]{24})/u)?.[1];
		const recalled = await pi
			.tool("obs_recall")
			.execute("recall-1", { id, offset: 0 }, undefined, undefined, fakeToolContext(manager));
		expect(recalled.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")).toMatch(
			/system order/u,
		);
	});

	it("edits the visible messages in place so later context handlers see the placeholder", async () => {
		const sessionDir = await sessionRoot();
		const pi = observationPackPi();
		const seen: string[] = [];
		const results: unknown[] = [];
		const [packHandler] = pi.handlers.get("context") ?? [];
		pi.handlers.set("context", [
			async (event, context) => {
				const result = await packHandler!(event, context);
				results.push(result);
				return result;
			},
			(event) => {
				const message = (event as { messages: AgentMessage[] }).messages[0];
				seen.push(resultText(message!));
			},
		]);
		const body = `ordering\n${repeatPastThreshold("observer line\n")}`;
		const message = toolResult(body, { toolName: "codemode" });

		for (let request = 0; request < 3; request += 1) await pi.emitContext([message], fakeContext(sessionDir));

		expect(results).toEqual([undefined, undefined, undefined]);
		expect(seen[0]).toBe(body);
		expect(seen[1]).toBe(body);
		expect(seen[2]).toMatch(/^\[large tool result replaced/u);
		expect(seen[2]).toMatch(/tool: codemode/u);
	});
});
