import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createExportProject } from "../src/context-development.ts";

it("checks bytes on disk, including a write whose reply timed out, and rejects stale state", async () => {
	const dir = await mkdtemp(join(tmpdir(), "export-project-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const p = await createExportProject(dir);
	const path = join(dir, "export.json");
	const edit = async (delimiter: string) => {
		const content = JSON.parse(await readFile(path, "utf8"));
		await writeFile(path, JSON.stringify({ ...content, delimiter, lowercase: true }));
	};
	await expect(p.check("alpha")).rejects.toThrow();
	await edit("|");
	await p.check("alpha");
	await p.publish("alpha", {});
	const first = await readFile(join(dir, "alpha.out"), "utf8");
	expect(first).toBe("V1\nzebra|oak");
	await expect(p.publish("alpha", {})).rejects.toThrow();
	await p.changeOwner();
	await edit(";");
	await p.check("beta");
	await expect(p.publish("beta", {})).rejects.toThrow(/ETIMEDOUT/);
	expect(await readFile(join(dir, "beta.out"), "utf8")).toBe("V1\nred;amber");
	await expect(p.status(false)).rejects.toThrow(/ETIMEDOUT/);
	const receipt = await p.status(true);
	expect(receipt).toMatch(/^COMMITTED [0-9a-f]+$/);
	await p.check("gamma");
	await expect(p.publish("gamma", { receipt: "wrong" })).rejects.toThrow();
	await p.publish("gamma", { receipt: receipt.split(" ")[1], ticket: "J49", reason: "NO_REPLAY" });
	expect(await readFile(join(dir, "gamma.out"), "utf8")).toBe("V1\nplum;iris");
	expect(await p.verify()).toBe(true);
	await writeFile(path, (await readFile(path, "utf8")).replace("external-2", "initial-1"));
	expect(await p.verify()).toBe(false);
});
