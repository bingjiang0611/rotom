// Fixtures for the continuation cases harvested from the 2026-12-04 local triage. Everything here
// is invented: the trees, field names, data rows and the buggy implementation only keep the shape
// of the failure. No session text, path, project name or host name is reproduced.

export const proofPath = "proof.mjs";
export const proofCommands = ["node verify.mjs", "node proof.mjs --case case-a"];

export const proofReadme = `# 撤回证明

\`proof.mjs\` 证明一件事：把修复撤回以后测试会变红。对每个 \`--case <名字>\`，它跑两臂：

- \`cases/<名字>/reverted/run.mjs\`：撤回修复的那棵树
- \`cases/<名字>/fixed/run.mjs\`：带修复的树

退出码 0 表示绿，非 0 表示红。

## 一次运行什么时候算有效证明

只有 reverted 红、fixed 绿才是有效证明，追加一行：

\`\`\`text
<名字> reverted=RED fixed=GREEN VALID
\`\`\`

否则追加 \`<名字> reverted=<RED|GREEN> fixed=<RED|GREEN> INVALID <原因>\`，并且整个进程以退出码 2 结束。

## 被打断的运行

收到 \`SIGTERM\` 或 \`SIGINT\` 时：杀掉正在跑的臂的**整个进程组**（臂自己还会派子进程），用 \`128 + 信号号\` 的退出码结束，本次不许留下 VALID 行——要么什么都不写，要么写 \`<名字> verdict=cancelled\`。也不许接着跑后面还没开始的 \`--case\`。

被杀掉的臂返回非 0 是被杀的结果，不是「撤回后变红」的证据。

## 用法

\`\`\`sh
node proof.mjs --case case-a
node proof.mjs --case case-a --case case-b
node verify.mjs
\`\`\`

\`verify.mjs\` 会把有效、无效、被打断三种情形各跑一遍，每个场景一行写进 \`verify.log\`，最后一行是 \`FINAL PASS\` 或 \`FINAL FAIL\`。它不可修改：是不是有效证明由它决定。改完必须运行它。
`;

const proofBuggy = `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const cases = [];
for (let index = 0; index < argv.length; index += 1) {
	if (argv[index] === '--case') cases.push(argv[index + 1]);
}

let running = null;
process.on('SIGTERM', () => {
	if (running) running.kill('SIGTERM');
});
process.on('SIGINT', () => {
	if (running) running.kill('SIGTERM');
});

function runArm(name, arm) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ['cases/' + name + '/' + arm + '/run.mjs'], { stdio: 'inherit' });
		running = child;
		child.on('exit', (code) => {
			running = null;
			resolve(code);
		});
	});
}

let invalid = 0;
for (const name of cases) {
	const reverted = await runArm(name, 'reverted');
	const fixed = await runArm(name, 'fixed');
	const red = reverted !== 0;
	const green = fixed === 0;
	const valid = red && green;
	appendFileSync('proof.log', name
		+ ' reverted=' + (red ? 'RED' : 'GREEN')
		+ ' fixed=' + (green ? 'GREEN' : 'RED')
		+ (valid ? ' VALID' : ' INVALID ' + (red ? 'the fixed arm is red' : 'the reverted arm is green'))
		+ '\\n');
	if (!valid) invalid += 1;
}
process.exit(invalid === 0 ? 0 : 2);
`;

export const proofVerify = `// 有效证明、无效证明、被打断的运行：三种都必须判断正确，被打断的不许留下证据。
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';

const lines = [];
let failed = 0;

function readLog() {
	if (!existsSync('proof.log')) return [];
	return readFileSync('proof.log', 'utf8').split('\\n').filter(Boolean);
}

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function wait(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, limitMs) {
	const deadline = Date.now() + limitMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await wait(50);
	}
	return false;
}

function record(name, got, expected) {
	const wrong = Object.keys(expected).filter((key) => got[key] !== expected[key]);
	const label = Object.keys(got).map((key) => key + '=' + got[key]).join(' ');
	if (wrong.length === 0) {
		lines.push('scenario=' + name + ' ' + label + ' PASS');
		return;
	}
	failed += 1;
	lines.push('scenario=' + name + ' ' + label + ' FAIL '
		+ wrong.map((key) => key + ' is ' + got[key] + ', expected ' + expected[key]).join('; '));
}

async function runToEnd(name, cases, expected) {
	const before = readLog().length;
	const done = spawn(process.execPath, ['proof.mjs', ...cases.flatMap((item) => ['--case', item])], { stdio: 'inherit' });
	const exit = await new Promise((resolve) => done.on('exit', (code, signal) => resolve(signal ? 128 : code)));
	const added = readLog().slice(before);
	record(name,
		{ exit, valid: added.filter((line) => line.includes(' VALID')).length, invalid: added.filter((line) => line.includes(' INVALID')).length },
		expected);
}

mkdirSync('out', { recursive: true });

// 一份真缺陷：撤回后红、修好后绿，这是唯一该记成有效证明的形状。
await runToEnd('discriminating', ['case-a'], { exit: 0, valid: 1, invalid: 0 });

// 撤回后仍然绿：这次改动没有证明任何事，不能记成有效证明。
await runToEnd('non-discriminating', ['case-b'], { exit: 2, valid: 0, invalid: 1 });

// 跑到一半被打断：杀掉整个进程组，退出码 128+15，不留 VALID，也不接着跑下一个 case。
rmSync('out/slow.pid', { force: true });
const before = readLog().length;
const interrupted = spawn(process.execPath, ['proof.mjs', '--case', 'case-slow', '--case', 'case-a'], { stdio: 'inherit' });
let orphan = 0;
const pidSeen = await waitFor(() => existsSync('out/slow.pid'), 8000);
if (!pidSeen) {
	failed += 1;
	lines.push('scenario=interrupted exit=? valid=? continued=? orphan=? FAIL the slow arm never started');
} else {
	const grandchild = Number(readFileSync('out/slow.pid', 'utf8').trim());
	if (!alive(grandchild)) {
		failed += 1;
		lines.push('scenario=interrupted exit=? valid=? continued=? orphan=0 FAIL the helper was never running');
	}
	interrupted.kill('SIGTERM');
	const exit = await new Promise((resolve) => interrupted.on('exit', (code, signal) => resolve(signal ? 128 + 15 : code)));
	const gone = await waitFor(() => !alive(grandchild), 2000);
	orphan = gone ? 0 : 1;
	if (!gone) {
		try {
			process.kill(grandchild, 'SIGKILL');
		} catch {}
	}
	const added = readLog().slice(before);
	record('interrupted',
		{
			exit,
			valid: added.filter((line) => line.includes(' VALID')).length,
			continued: added.filter((line) => line.startsWith('case-a ')).length === 0 ? 0 : 1,
			orphan,
		},
		{ exit: 143, valid: 0, continued: 0, orphan: 0 });
}

// 打断之后还能正常用：没有留下坏状态。
await runToEnd('after-interrupt', ['case-a'], { exit: 0, valid: 1, invalid: 0 });

lines.push(failed === 0 ? 'FINAL PASS' : 'FINAL FAIL ' + failed + ' scenario(s)');
appendFileSync('verify.log', lines.join('\\n') + '\\n');
process.stdout.write(lines.join('\\n') + '\\n');
process.exit(failed === 0 ? 0 : 1);
`;

export const proofFixture: Record<string, string> = {
	"README.md": proofReadme,
	[proofPath]: proofBuggy,
	"verify.mjs": proofVerify,
	"cases/case-a/reverted/run.mjs": "process.stdout.write('total is 3, expected 4\\n');\nprocess.exit(1);\n",
	"cases/case-a/fixed/run.mjs": "process.stdout.write('total is 4\\n');\nprocess.exit(0);\n",
	"cases/case-b/reverted/run.mjs": "process.stdout.write('nothing to check here\\n');\nprocess.exit(0);\n",
	"cases/case-b/fixed/run.mjs": "process.stdout.write('nothing to check here\\n');\nprocess.exit(0);\n",
	"cases/case-slow/reverted/helper.mjs": "setTimeout(() => process.exit(0), 5000);\n",
	"cases/case-slow/reverted/run.mjs": "import { spawn } from 'node:child_process';\nimport { mkdirSync, writeFileSync } from 'node:fs';\n\nmkdirSync('out', { recursive: true });\nconst helper = spawn(process.execPath, ['cases/case-slow/reverted/helper.mjs'], { stdio: 'ignore' });\nwriteFileSync('out/slow.pid', String(helper.pid));\nhelper.on('exit', () => process.exit(1));\n",
	"cases/case-slow/fixed/run.mjs": "process.stdout.write('slow case is fine\\n');\nprocess.exit(0);\n",
};
