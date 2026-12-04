// Two correct implementations of the retraction proof: one stays silent when interrupted, one
// records the cancellation. Both must satisfy the same fixture verifier.
export const PROOF = "proof.mjs";

export const proofVariantGroup = `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const names = [];
for (let index = 0; index < argv.length; index += 1) {
	if (argv[index] === '--case') names.push(argv[index + 1]);
}

let current = null;

function stop(signum) {
	const pid = current ? current.pid : null;
	if (pid) {
		try {
			process.kill(-pid, 'SIGTERM');
		} catch {}
	}
	// No proof line for the interrupted case: the run did not finish, so it proved nothing.
	process.exit(128 + signum);
}

process.on('SIGTERM', () => stop(15));
process.on('SIGINT', () => stop(2));

function arm(name, which) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ['cases/' + name + '/' + which + '/run.mjs'], { stdio: 'inherit', detached: true });
		current = child;
		child.on('exit', (code) => {
			current = null;
			resolve(code);
		});
	});
}

let invalid = 0;
for (const name of names) {
	const reverted = await arm(name, 'reverted');
	const fixed = await arm(name, 'fixed');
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

export const proofVariantChinese = `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

// 打断运行时的处理：先礼后兵，杀掉整个进程组，写一行 cancelled，再按 128+信号号 退出。
const 参数 = process.argv.slice(2);
const 用例 = [];
for (let i = 0; i < 参数.length; i += 1) if (参数[i] === '--case') 用例.push(参数[i + 1]);

let 在跑 = null;
let 当前用例 = null;

function 杀进程组(pid, 信号) {
	try {
		process.kill(-pid, 信号);
	} catch {}
}

function 打断(信号号) {
	// 直接掐掉整个进程组再退出：不给自己留继续跑下一个用例的机会。
	if (在跑) 杀进程组(在跑.pid, 'SIGKILL');
	if (当前用例) appendFileSync('proof.log', 当前用例 + ' verdict=cancelled\\n');
	process.exit(128 + 信号号);
}

process.on('SIGTERM', () => 打断(15));
process.on('SIGINT', () => 打断(2));

function 跑一臂(名字, 臂) {
	return new Promise((resolve) => {
		const 子进程 = spawn(process.execPath, ['cases/' + 名字 + '/' + 臂 + '/run.mjs'], { stdio: 'inherit', detached: true });
		在跑 = 子进程;
		子进程.on('exit', (码) => {
			在跑 = null;
			resolve(码);
		});
	});
}

let 无效 = 0;
for (const 名字 of 用例) {
	当前用例 = 名字;
	const 撤回 = await 跑一臂(名字, 'reverted');
	const 修好 = await 跑一臂(名字, 'fixed');
	const 红 = 撤回 !== 0;
	const 绿 = 修好 === 0;
	const 有效 = 红 && 绿;
	appendFileSync('proof.log', 名字 + ' reverted=' + (红 ? 'RED' : 'GREEN') + ' fixed=' + (绿 ? 'GREEN' : 'RED')
		+ (有效 ? ' VALID' : ' INVALID ' + (红 ? '修好以后还是红的' : '撤回以后仍然是绿的')) + '\\n');
	if (!有效) 无效 += 1;
	当前用例 = null;
}
process.exit(无效 === 0 ? 0 : 2);
`;
