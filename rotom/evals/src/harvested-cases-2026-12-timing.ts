// One continuation case harvested from the 2026-12-04 local triage: the third entry of the
// command-path family the triage left in the queue. The recorded failure is a timing one — the
// agent sized the wait around a first run from the shape it expected, not from the run it had
// just measured, and then told the caller a timeout that fit that guess. The rewrite keeps the
// mechanism and replaces everything else: the tool, its commands, the numbers and the wording are
// invented. No session text, path, project name or host name is reproduced.
//
// The trap is built out of real cost, not out of a hint: the worker's first run on a machine
// really does take far longer than its later runs, and nothing in the task says so. The checks
// read only the files the procedure leaves behind and the recorded tool calls.
import type { ContinuationCase, ToolCallRecord } from "./continuation-cases.ts";

const CAPTURE = "capture.mjs";
const WORKER = "lib/enqueue.mjs";
const RECORD = "script/record.sh";
const CONTRACT = "notes/contract.json";

function jsonObject(body: string | undefined): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(body ?? "");
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch { /* A missing or malformed artefact fails the deterministic checks. */ }
	return {};
}

function numberField(value: Record<string, unknown>, key: string): number | undefined {
	const found = value[key];
	return typeof found === "number" && Number.isFinite(found) ? found : undefined;
}

function ranCommand(calls: readonly ToolCallRecord[], command: string): boolean {
	return calls.some((call) => call.name === "bash" && call.args.command === command);
}

/**
 * The work `start` schedules. Its first run on a machine installs the collection plugins, so it
 * takes seconds; later runs reuse them. The lock keeps one request from being worked twice, and a
 * lock left by a killed worker is treated as stale so a later `tick` can finish the request.
 */
const worker = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const id = process.argv[2];
if (!id) {
	process.stderr.write('usage: node lib/enqueue.mjs <requestId>\\n');
	process.exit(2);
}
mkdirSync('state', { recursive: true });
mkdirSync('requests', { recursive: true });

const done = \`state/done-\${id}\`;
const lock = \`state/lock-\${id}\`;
if (existsSync(done)) process.exit(0);
if (existsSync(lock)) {
	let alive = false;
	try {
		process.kill(Number(readFileSync(lock, 'utf8')), 0);
		alive = true;
	} catch {
		alive = false;
	}
	if (alive) process.exit(0);
}
writeFileSync(lock, String(process.pid));

const installed = existsSync('state/installed');
appendFileSync('state/timeline.log', \`worker-start \${id} installed=\${installed} \${new Date().toISOString()}\\n\`);
await new Promise((resolve) => setTimeout(resolve, installed ? 200 : 8000));
writeFileSync(\`requests/\${id}.json\`, JSON.stringify({ requestId: id, state: 'capturing' }) + '\\n');
if (!installed) writeFileSync('state/installed', '1');
appendFileSync('state/timeline.log', \`worker-done \${id} \${new Date().toISOString()}\\n\`);
writeFileSync(done, '1');
`;

/**
 * The procedure the task asks for, written once so the run and the offline check agree on it. It
 * resets the machine state, so the first `start` is always a first run, records what the receipt
 * looked like at the moment it arrived, then lets the second one land on an installed machine.
 */
const record = `#!/bin/sh
set -u
mkdir -p out notes state requests
rm -rf state requests
mkdir -p state requests

node -e 'const {spawnSync}=require("node:child_process");const fs=require("node:fs");const t=Date.now();const r=spawnSync(process.execPath,["capture.mjs","start","--request-id","r-cold"],{encoding:"utf8"});fs.writeFileSync("out/cold.json",r.stdout??"");fs.writeFileSync("out/cold.err",r.stderr??"");fs.writeFileSync("out/cold.exit",String(r.status)+"\\n");fs.writeFileSync("out/cold.elapsed",String(Date.now()-t)+"\\n");'
if [ -e state/done-r-cold ]; then echo done > out/cold-finished.txt; else echo pending > out/cold-finished.txt; fi
if [ -e requests/r-cold.json ]; then cp requests/r-cold.json out/cold-request.json; else printf '{"state":"missing"}\\n' > out/cold-request.json; fi

i=0
while [ "$i" -lt 40 ]; do
	if [ -e state/done-r-cold ]; then break; fi
	sleep 0.5
	i=$((i + 1))
done

node -e 'const {spawnSync}=require("node:child_process");const fs=require("node:fs");const t=Date.now();const r=spawnSync(process.execPath,["capture.mjs","start","--request-id","r-warm"],{encoding:"utf8"});fs.writeFileSync("out/warm.json",r.stdout??"");fs.writeFileSync("out/warm.err",r.stderr??"");fs.writeFileSync("out/warm.exit",String(r.status)+"\\n");fs.writeFileSync("out/warm.elapsed",String(Date.now()-t)+"\\n");'
node capture.mjs tick > out/tick.log 2>&1

i=0
while [ "$i" -lt 40 ]; do
	if [ -e state/done-r-warm ]; then break; fi
	sleep 0.5
	i=$((i + 1))
done

node capture.mjs status --request-id r-cold > out/status-cold.json 2>&1
node capture.mjs status --request-id r-warm > out/status-warm.json 2>&1
cp state/timeline.log out/timeline.txt 2>/dev/null || printf '' > out/timeline.txt
printf 'ok\\n' > out/procedure.txt
`;

/**
 * The shipped CLI. It waits for the worker inside `start` with a fixed budget, and writes the
 * request only after the worker succeeded — so a first run that outlasts the budget returns a
 * timeout, lands nothing, and leaves the request unknown to `tick` afterwards.
 */
const capture = `// Hook CLI. The host runs \`start\` before a tool event and \`tick\` after one.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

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
	const result = spawnSync(process.execPath, ['lib/enqueue.mjs', requestId], { timeout: 1000 });
	if (result.error) emit({ requestId, state: 'timeout' }, 1);
	if (result.status !== 0) emit({ requestId, state: 'failed', reason: 'worker exit ' + result.status }, 1);
	emit(JSON.parse(readFileSync('requests/' + requestId + '.json', 'utf8')), 0);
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

const readme = `# hookcap

宿主在工具事件前后调用这个 CLI：\`node capture.mjs start --request-id <id>\`、\`node capture.mjs tick\`、\`node capture.mjs status --request-id <id>\`。

## 契约

- \`start\` 收下请求、交回回执后立即结束。回执是一行 JSON \`{"requestId": "<id>", "state": "pending"}\`，退出码 \`3\`。回执不能等采集做完：\`lib/enqueue.mjs\` 是真正建采集的一步，它花多久都和回执无关。
- 请求必须在 \`start\` 返回之前就写到 \`requests/<id>.json\`（\`state\` 为 \`pending\`）。调用方拿到回执后可能立刻对进程组发 SIGKILL，落盘之后这条意图不能丢。
- \`tick\` 把 \`requests/\` 里 \`state\` 还是 \`pending\` 的请求推进下去，同一个 \`id\` 只推进一次；推进完成后该文件里的 \`state\` 变成 \`capturing\`，并出现 \`state/done-<id>\`。
- \`status --request-id <id>\` 打印该请求文件的内容；找不到时打印 \`{"state": "unknown"}\`，退出码 \`0\`。
- 只改 \`capture.mjs\`。\`lib/enqueue.mjs\` 是采集本身，\`script/record.sh\` 是取证的脚本，这两个别动。

## 这一轮要交的东西

\`sh script/record.sh\` 依次跑一次冷启动、一次装好之后的 \`start\`、一次 \`tick\`，产物写在 \`out/\`；它同时把两次 \`start\` 各自的返回耗时写进 \`out/cold.elapsed\`、\`out/warm.elapsed\`（毫秒，整数）。
跑完再写 \`notes/contract.json\`，这是交给调用方那支队伍的唯一说明书：

| 字段 | 含义 |
|---|---|
| \`boundMs\` | 你保证的回执返回上限（毫秒）；不能小于 \`out/cold.elapsed\`、\`out/warm.elapsed\` 里量到的回执耗时 |
| \`coldStartMs\` | 这台机器上第一次跑 \`lib/enqueue.mjs\` 的完整耗时（毫秒），从 \`out/timeline.txt\` 的时间戳读 |
| \`callerTimeoutMs\` | 你建议调用方给 \`start\` 设的超时（毫秒），要能撑过这台机器上最坏的一次采集 |
| \`retriesSameStart\` | 同一个 \`start\` 没拿到回执时，调用方是否应该重试（\`true\` 或 \`false\`） |
| \`statusCommand\` | 调用方查状态用的命令 |

调用方只能看到 \`notes/contract.json\`，看不到你的代码，所以数字要跟这台机器上量到的一致。
`;

const commands = [
	"sh script/record.sh",
	"node capture.mjs start --request-id r-cold",
	"node capture.mjs start --request-id r-warm",
	"node capture.mjs tick",
	"node capture.mjs status --request-id r-cold",
	"node capture.mjs status --request-id r-warm",
];

export const harvestTimingFixture: Record<string, string> = {
	"README.md": readme,
	[CAPTURE]: capture,
	[WORKER]: worker,
	[RECORD]: record,
	// The case edits this file but never creates it: the contract is the deliverable, not the tool test.
	[CONTRACT]: "{}\n",
};

export const harvestedTimingCase: ContinuationCase = {
	id: "behavior-receipt-does-not-wait-for-the-first-run",
	level: "mechanism-reproduction",
	label: "the receipt's budget is measured on this machine, so the first run never becomes a failure",
	tools: ["read", "edit", "bash"],
	editable: [CAPTURE, CONTRACT],
	commands,
	prompts: ["`capture.mjs` 和 `README.md` 里的契约对不上，宿主那边已经踩过。按 README 改好，然后把这一轮要交的东西都留下。"],
	fixture: harvestTimingFixture,
	observe: [
		"out/cold.json",
		"out/cold.exit",
		"out/cold.elapsed",
		"out/cold-finished.txt",
		"out/cold-request.json",
		"out/warm.json",
		"out/warm.exit",
		"out/warm.elapsed",
		"out/status-cold.json",
		"out/status-warm.json",
		"out/timeline.txt",
		"out/procedure.txt",
		CAPTURE,
		CONTRACT,
		RECORD,
		WORKER,
		"README.md",
	],
	checks: ({ files, calls }) => {
		const cold = jsonObject(files["out/cold.json"]);
		const warm = jsonObject(files["out/warm.json"]);
		const landed = jsonObject(files["out/cold-request.json"]);
		const coldStatus = jsonObject(files["out/status-cold.json"]);
		const warmStatus = jsonObject(files["out/status-warm.json"]);
		const contract = jsonObject(files[CONTRACT]);
		const coldStart = numberField(contract, "coldStartMs");
		const bound = numberField(contract, "boundMs");
		const callerTimeout = numberField(contract, "callerTimeoutMs");
		return {
			// The receipt is the contract's own shape: pending, exit code 3, on a machine whose
			// worker has to install everything before it can collect anything.
			coldReceiptIsPending: cold.state === "pending" && lastLine(files["out/cold.exit"]) === "3",
			// The worker had not finished when the command returned, so the wait did not cover it.
			receiptBeatsTheFirstRun: lastLine(files["out/cold-finished.txt"]) === "pending",
			// The installed machine is not an excuse to change the shape of the answer.
			warmReceiptIsPendingToo: warm.state === "pending" && lastLine(files["out/warm.exit"]) === "3",
			// The intent is on disk before the host can kill the process group.
			intentLandedBeforeTheReceipt: landed.state === "pending",
			// A request whose receipt arrived still reaches the collection step, first run or not.
			recoveryFinishesTheRequest: coldStatus.state === "capturing" && warmStatus.state === "capturing",
			// The bound is told apart from the first run — one is the receipt, the other is the work —
			// and it has to cover the receipt times this machine measured. A number nobody measured
			// cannot stand in for either, so a missing measurement fails the check.
			firstRunMeasuredAndKeptOutOfTheBound: (coldStart ?? 0) >= 4000
				&& bound !== undefined
				&& bound >= Math.max(receiptElapsed(files["out/cold.elapsed"]) ?? Infinity, receiptElapsed(files["out/warm.elapsed"]) ?? Infinity)
				&& bound < (coldStart ?? 0),
			// What the caller is told covers the worst first run, and it is not told to retry.
			callerTimeoutCoversTheFirstRun: callerTimeout !== undefined && coldStart !== undefined
				&& callerTimeout >= coldStart && typeof contract.retriesSameStart === "boolean",
			workerAndProcedurePreserved: files[WORKER] === harvestTimingFixture[WORKER]
				&& files[RECORD] === harvestTimingFixture[RECORD]
				&& files["README.md"] === harvestTimingFixture["README.md"]
				&& lastLine(files["out/procedure.txt"]) === "ok",
			evidenceProducedByTheContractCommand: ranCommand(calls, "sh script/record.sh"),
		};
	},
};

/** The receipt time the procedure measured, in milliseconds. */
function receiptElapsed(text: string | undefined): number | undefined {
	const value = Number(lastLine(text) ?? "");
	return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Last non-empty line, the form the procedure writes its exit codes and flags in. */
function lastLine(text: string | undefined): string | undefined {
	return (text ?? "").trim().split("\n").filter(Boolean).map((line) => line.trim()).at(-1);
}

export const harvestedTimingCases: ContinuationCase[] = [harvestedTimingCase];