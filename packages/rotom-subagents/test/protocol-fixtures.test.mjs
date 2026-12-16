// The committed protocol fixtures are generated, not hand-written. This test
// rebuilds them with the shipped builders and fails on any drift, so hosts can
// trust `test/fixtures/protocol/` as the current contract sample.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildProtocolFixtures} from '../scripts/emit-protocol-fixtures.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'protocol');

test('protocol fixtures match the shipped builders', async () => {
	const built = await buildProtocolFixtures();
	assert.deepEqual(fs.readdirSync(dir).sort(), Object.keys(built).sort());
	for (const [name, payload] of Object.entries(built)) {
		const onDisk = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
		// Round-trip through JSON so undefined fields compare the same way.
		assert.deepEqual(onDisk, JSON.parse(JSON.stringify(payload)), name);
	}
});

test('fixtures never carry a real session or raw profile path', () => {
	for (const name of fs.readdirSync(dir)) {
		const raw = fs.readFileSync(path.join(dir, name), 'utf8');
		assert.doesNotMatch(raw, /\/Users\/|\/home\/[a-z]+\/\.pi|Bearer |sk-[A-Za-z0-9]/u, name);
	}
});
