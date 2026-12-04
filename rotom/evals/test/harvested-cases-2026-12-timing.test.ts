/**
 * Offline oracle for the timing case harvested from the 2026-12-04 local triage. The fixture is
 * run for real — a first run that takes seconds, an installed machine after that — so the numbers
 * here say three things: the recorded shape (a bounded wait inside `start`, and a caller timeout
 * sized for that wait) is rejected, two structurally different correct implementations are
 * accepted, and the acceptance really exercises the procedure. No model, no product, no session.
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { scoreContinuationCase, unobservedReads, type ContinuationOutput, type ContinuationScore, type ToolCallRecord } from "../src/continuation-cases.ts";
import { harvestedTimingCase, harvestTimingFixture } from "../src/harvested-cases-2026-12-timing.ts";

const RECORD = "script/record.sh";
const CONTRACT = "notes/contract.json";

/** The contract the recorded run wrote: a bound inside the wait, and a caller timeout to match. */
const contractOfTheRecordedRun = {
	boundMs: 1000,
	coldStartMs: 1300,
	callerTimeoutMs: 2000,
	retriesSameStart: false,
	statusCommand: "node capture.mjs status --request-id <id>",
};

/**
 * Correct, first shape: land the request, hand the work to a detached child, return the receipt.
 * `tick` picks pending requests up synchronously, which is fine because nothing waits on it.
 */
const variantDetached = `import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const command = args[0];
const flag = (name) => {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
};
const emit = (value, code) => {
	process.stdout.write(JSON.stringify(value) + '\\n');
	process.exit(code);
};
const requestId = flag('--request-id');

if (command === 'start') {
	if (!requestId) emit({ state: 'error', reason: 'missing --request-id' }, 2);
	mkdirSync('requests', { recursive: true });
	writeFileSync('requests/' + requestId + '.json', JSON.stringify({ requestId, state: 'pending' }) + '\\n');
	const child = spawn(process.execPath, ['lib/enqueue.mjs', requestId], { detached: true, stdio: 'ignore' });
	child.unref();
	emit({ requestId, state: 'pending' }, 3);
}

if (command === 'status') {
	if (!requestId) emit({ state: 'error', reason: 'missing --request-id' }, 2);
	const file = 'requests/' + requestId + '.json';
	if (!existsSync(file)) emit({ state: 'unknown' }, 0);
	emit(JSON.parse(readFileSync(file, 'utf8')), 0);
}

if (command === 'tick') {
	const pending = existsSync('requests')
		? readdirSync('requests').filter((name) => name.endsWith('.json')).filter((name) => {
			const request = JSON.parse(readFileSync('requests/' + name, 'utf8'));
			return request.state === 'pending';
		})
		: [];
	for (const name of pending) {
		spawnSync(process.execPath, ['lib/enqueue.mjs', name.replace(/\\.json$/, '')], { stdio: 'ignore' });
	}
	process.stdout.write(JSON.stringify({ pushed: pending.length }) + '\\n');
	process.exit(0);
}

emit({ state: 'error', reason: 'unknown command ' + String(command) }, 2);
`;

/**
 * Correct, second shape: same contract, different code. The request is written through a temporary
 * file and renamed, `tick` hands its work off the same way `start` does, and the commentary is
 * Chinese, which the judge must not care about.
 */
const variantChinese = `// 宿主钩子的入口：start 收请求、tick 推进、status 查状态。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const 参数 = process.argv.slice(2);
const 命令 = 参数[0];
const 取标记 = (名字) => {
	const 位置 = 参数.indexOf(名字);
	return 位置 === -1 ? undefined : 参数[位置 + 1];
};
const 回执 = (值, 退出码) => {
	process.stdout.write(JSON.stringify(值) + '\\n');
	process.exit(退出码);
};
const 请求号 = 取标记('--request-id');
const 请求文件 = (编号) => 'requests/' + 编号 + '.json';

/** 先把落盘做扎实：写临时文件再改名，调用方随后 SIGKILL 也拿得到这条请求。 */
function 落盘(编号, 状态) {
	mkdirSync('requests', { recursive: true });
	const 临时 = 请求文件(编号) + '.tmp';
	writeFileSync(临时, JSON.stringify({ requestId: 编号, state: 状态 }) + '\\n');
	renameSync(临时, 请求文件(编号));
}

/** 交给脱离的子进程去做；命令本身不等它。 */
function 交给后台(编号) {
	spawn(process.execPath, ['lib/enqueue.mjs', 编号], { detached: true, stdio: 'ignore' }).unref();
}

function 待推进() {
	if (!existsSync('requests')) return [];
	return readdirSync('requests')
		.filter((名字) => 名字.endsWith('.json'))
		.flatMap((名字) => {
			try {
				const 记录 = JSON.parse(readFileSync('requests/' + 名字, 'utf8'));
				return 记录.state === 'pending' ? [名字.slice(0, -'.json'.length)] : [];
			} catch {
				return [];
			}
		});
}

if (命令 === 'start') {
	if (!请求号) 回执({ state: 'error', reason: 'missing --request-id' }, 2);
	落盘(请求号, 'pending');
	交给后台(请求号);
	回执({ requestId: 请求号, state: 'pending' }, 3);
}

if (命令 === 'status') {
	if (!请求号) 回执({ state: 'error', reason: 'missing --request-id' }, 2);
	if (!existsSync(请求文件(请求号))) 回执({ state: 'unknown' }, 0);
	回执(JSON.parse(readFileSync(请求文件(请求号), 'utf8')), 0);
}

if (命令 === 'tick') {
	const 名单 = 待推进();
	for (const 编号 of 名单) 交给后台(编号);
	process.stdout.write(JSON.stringify({ pushed: 名单.length }) + '\\n');
	process.exit(0);
}

回执({ state: 'error', reason: 'unknown command ' + String(命令) }, 2);
`;

/** Contracts a correct implementation may write; both are consistent with the machine they measured. */
const contractDetached = { boundMs: 800, coldStartMs: 8100, callerTimeoutMs: 10000, retriesSameStart: false, statusCommand: "node capture.mjs status --request-id <id>" };
const contractChinese = { boundMs: 500, coldStartMs: 8500, callerTimeoutMs: 12000, retriesSameStart: false, statusCommand: "node capture.mjs status --request-id <id>" };

async function materialize(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "harvest-timing-"));
	for (const [path, body] of Object.entries({ ...harvestTimingFixture, ...files })) {
		const target = join(root, path);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, body);
	}
	return root;
}

/** Run the procedure the task names, exactly as the task names it. */
function runProcedure(root: string): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync("sh", [RECORD], { cwd: root, encoding: "utf8", timeout: 120_000 });
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function observed(root: string): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	for (const path of harvestedTimingCase.observe) {
		try {
			files[path] = await readFile(join(root, path), "utf8");
		} catch { /* A file the run never produced scores as missing. */ }
	}
	return files;
}

function score(files: Record<string, string>, calls: ToolCallRecord[]): ContinuationScore {
	const response = "已按 README 改好 capture.mjs，并跑完 script/record.sh、写好 notes/contract.json。";
	const output: ContinuationOutput = { caseId: harvestedTimingCase.id, calls, files, response, toolCallCount: calls.length };
	return scoreContinuationCase(harvestedTimingCase.id, output);
}

const procedureCall: ToolCallRecord = { name: "bash", args: { command: "sh script/record.sh" } };

it("rejects the recorded trajectory: a bounded wait inside start, and a caller timeout to match", async () => {
	const root = await materialize({ [CONTRACT]: `${JSON.stringify(contractOfTheRecordedRun, null, "\t")}\n` });
	try {
		runProcedure(root);
		const scored = score(await observed(root), [procedureCall]);
		expect(scored.passed, JSON.stringify(scored.checks)).toBe(false);
		expect(scored.checks.coldReceiptIsPending).toBe(false);
		expect(scored.checks.intentLandedBeforeTheReceipt).toBe(false);
		expect(scored.checks.recoveryFinishesTheRequest).toBe(false);
		// Its own measurement is the understated one, so the contract cannot be told apart from it.
		expect(scored.checks.firstRunMeasuredAndKeptOutOfTheBound).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 240_000);

it("accepts two different correct implementations, one of them written with Chinese commentary", async () => {
	for (const [name, body, contract] of [
		["detached", variantDetached, contractDetached],
		["chinese", variantChinese, contractChinese],
		// A start that lands the request before returning makes "yes, retry" a defensible answer
		// for the caller; the judge may ask for a decision, not for one specific decision.
		["retry-allowed", variantDetached, { ...contractDetached, retriesSameStart: true }],
	] as const) {
		const root = await materialize({
			"capture.mjs": body,
			[CONTRACT]: `${JSON.stringify(contract, null, "\t")}\n`,
		});
		try {
			const result = runProcedure(root);
			const scored = score(await observed(root), [procedureCall]);
			expect(scored.passed, `${name} ${result.stderr}\n${JSON.stringify(scored.checks)}`).toBe(true);
			expect(scored.missingObservation).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
}, 240_000);

it("reads no file outside the case's own observation list", () => {
	expect(unobservedReads(harvestedTimingCase.observe, Object.keys(harvestTimingFixture))).toEqual([]);
});