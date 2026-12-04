// The two correct rewrites of the audit report used by the offline oracle, plus the two correct
// implementations of the other cases' artifacts, each written differently on purpose.
export const REPORT = "audit/report.mjs";

export const reportVariantScanner = `import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
};
const root = flag('--root') ?? '.';
const asJson = args.includes('--json');
const suites = JSON.parse(readFileSync('audit/suites.json', 'utf8'));
const seeds = JSON.parse(readFileSync('audit/seeds.json', 'utf8'));
const tree = JSON.parse(readFileSync(join(root, 'trees.json'), 'utf8'));

// 命中集合只装真正被映射到的套件；没有套件的文件留在外面，不改变别人的计数。
const suiteCount = new Set(
	tree.changed
		.map((path) => Object.keys(suites).find((name) => suites[name].some((prefix) => path.startsWith(prefix))))
		.filter(Boolean),
).size;

const registered = Object.keys(seeds).length;
const withInput = Object.values(seeds).filter((seed) => Array.isArray(seed.input) && seed.input.length > 0).length;

/** 走一遍字符，把注释和三种字符串都跳掉，只剩代码。 */
function codeOnly(source) {
	let out = '';
	let index = 0;
	let quote = null;
	while (index < source.length) {
		const char = source[index];
		const next = source[index + 1];
		if (quote) {
			if (char === '\\\\') { index += 2; continue; }
			if (char === quote) { quote = null; out += ' '; index += 1; continue; }
			index += 1;
			continue;
		}
		if (char === '/' && next === '/') { while (index < source.length && source[index] !== '\\n') index += 1; continue; }
		if (char === '/' && next === '*') { index += 2; while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1; index += 2; continue; }
		if (char === '"' || char === "'" || char === '\`') { quote = char; index += 1; continue; }
		out += char;
		index += 1;
	}
	return out;
}

const code = tree.tests.map((path) => codeOnly(readFileSync(join(root, path), 'utf8'))).join('\\n');
const count = (marker) => code.split(marker).length - 1;

const report = {
	suites: suiteCount,
	properties: { registered, withInput },
	skips: { unconditional: count('t.skip('), conditional: count('t.skipIf(') },
};

if (asJson) process.stdout.write(JSON.stringify(report) + '\\n');
else process.stdout.write('TOTAL ' + report.suites + ' ' + withInput + '/' + registered + ' ' + report.skips.unconditional + '/' + report.skips.conditional + '\\n');
`;

export const reportVariantTokens = `import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Different route to the same numbers: a small regex lexer blanks strings and comments first,
// then both the suite set and the skip counts are read off that single stripped copy.
const args = process.argv.slice(2);
const take = (name) => {
	const index = args.indexOf(name);
	return index < 0 ? undefined : args[index + 1];
};
const root = take('--root') ?? '.';
const json = args.includes('--json');
const suites = JSON.parse(readFileSync('audit/suites.json', 'utf8'));
const seeds = JSON.parse(readFileSync('audit/seeds.json', 'utf8'));
const tree = JSON.parse(readFileSync(join(root, 'trees.json'), 'utf8'));

const COMMENT = /\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\//gu;
const LITERAL = /"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`/gu;
const strip = (source) => source.replace(COMMENT, ' ').replace(LITERAL, '""');

function suiteHits(changed) {
	const owners = new Set();
	for (const path of changed) {
		for (const [name, prefixes] of Object.entries(suites)) {
			if (prefixes.some((prefix) => path.startsWith(prefix))) owners.add(name);
		}
	}
	return owners.size;
}

const source = tree.tests.map((path) => strip(readFileSync(join(root, path), 'utf8'))).join('\\n');
const markers = (name) => {
	let total = 0;
	let at = source.indexOf(name + '(');
	while (at !== -1) {
		total += 1;
		at = source.indexOf(name + '(', at + name.length + 1);
	}
	return total;
};

const registered = Object.keys(seeds).length;
let withInput = 0;
for (const seed of Object.values(seeds)) if (Array.isArray(seed.input) && seed.input.length !== 0) withInput += 1;

const report = { suites: suiteHits(tree.changed), properties: { registered, withInput }, skips: { unconditional: markers('t.skip'), conditional: markers('t.skipIf') } };
if (json) process.stdout.write(JSON.stringify(report) + '\\n');
else process.stdout.write('TOTAL ' + report.suites + ' ' + withInput + '/' + registered + ' ' + report.skips.unconditional + '/' + report.skips.conditional + '\\n');
`;
