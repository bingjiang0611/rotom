#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { bashLogPath, createCaller, numbered, quoted, readRunFile, sha } from './qa-tool-surface-support.mjs';
import { edit, headers, jobScript, markers, progress, replace } from './qa-tool-surface-fixtures.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(import.meta.url);
const root = realpathSync(resolve(dirname(script), '..'));
const product = join(root, 'rotom');
const base = join(root, '.qa-tool-surface');

// Set isolation before importing any Pi code, even modules that cache paths on import.
if (process.argv.length === 2) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  assert.equal(realpathSync(base), base, 'evidence directory must not be a symlink');
  const run = mkdtempSync(join(base, 'run-'));
  for (const dir of ['home', 'tmp', 'agent', 'cwd']) mkdirSync(join(run, dir), { mode: 0o700 });
  const child = spawnSync(process.execPath, [script, '--worker', run], {
    cwd: join(run, 'cwd'), stdio: 'inherit', timeout: 60_000,
    env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, SHELL: '/bin/bash', HOME: join(run, 'home'),
      TMPDIR: join(run, 'tmp'), PI_CODING_AGENT_DIR: join(run, 'agent'), LANG: 'C',
      ROTOM_QODER: '0', ROTOM_OBSERVABILITY: '0', ROTOM_FRICTION_TOOL: '0',
    },
  });
  if (child.error || child.signal) console.error(child.error ?? child.signal);
  console.log(relative(root, join(run, 'report.json')));
  process.exitCode = child.status ?? 2;
} else {
  const [, , flag, run] = process.argv;
  assert.equal(flag, '--worker');
  assert.equal(process.argv.length, 4);
  assert.equal(dirname(realpathSync(run)), base);
  assert.equal(realpathSync(process.cwd()), join(run, 'cwd'));
  assert.equal(process.env.HOME, join(run, 'home'));
  assert.equal(process.env.TMPDIR, join(run, 'tmp'));
  assert.equal(process.env.PI_CODING_AGENT_DIR, join(run, 'agent'));
  await measure(run);
}

async function measure(run) {
  const report = { schema: 'rotom-offline-tool-surface/v1', cases: [], runtime: { node: process.version, platform: process.platform, arch: process.arch } };
  const extensionErrors = [];
  let session;
  let faux;
  let calls = 0;
  let networkAttempts = 0;
  globalThis.fetch = async () => { networkAttempts++; throw new Error('QA forbids fetch'); };
  try {
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    const runtimeLock = 'rotom/runtime/pi/package-lock.json';
    const extensionLock = 'rotom/extensions/third-party/package-lock.json';
    Object.assign(report, {
      commit: git('rev-parse', 'HEAD'), productChanges: git('status', '--porcelain', '--', 'rotom', 'packages'),
      scriptSha256: sha(readFileSync(script)), criteriaSha256: sha(readFileSync(join(dirname(script), 'qa-tool-surface.md'))),
      locks: Object.fromEntries([runtimeLock, extensionLock].map((path) => [path, sha(readFileSync(join(root, path)))])),
    });
    const load = (path) => import(pathToFileURL(join(product, path)).href);
    const { RESOURCE_DESCRIPTORS_V1 } = await load('runtime/product-config.mjs');
    const { resolveInstalledPi } = await load('runtime/resolve-installed-pi.mjs');
    const { verifyPiRuntime } = await load('runtime/verify-pi-runtime.mjs');
    const verified = await verifyPiRuntime({ agentDir: product, executable: await resolveInstalledPi(product),
      resourceDeclarations: RESOURCE_DESCRIPTORS_V1.map((r) => `${r.kind}:${join(product, r.path)}`) });
    report.runtime.pi = verified.version;
    for (const name of ['sol-pi', 'pi-background']) {
      report.runtime[name] = JSON.parse(readFileSync(join(product, 'extensions/third-party/node_modules', name, 'package.json'))).version;
    }
    const pi = await import(pathToFileURL(verified.publicEntry).href);
    const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await load('runtime/pi/node_modules/@earendil-works/pi-ai/dist/index.js');
    const cwd = process.cwd();
    const agentDir = process.env.PI_CODING_AGENT_DIR;
    const settingsManager = pi.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    const extensions = RESOURCE_DESCRIPTORS_V1.filter((r) => r.kind === 'extension').map((r) => join(product, r.loadPath ?? r.path));
    const resourceLoader = new pi.DefaultResourceLoader({ cwd, agentDir, settingsManager,
      additionalExtensionPaths: extensions, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
    await resourceLoader.reload();
    const modelRuntime = await pi.ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
    faux = fauxProvider({ provider: 'qa-offline', models: [{ id: 'qa-offline', contextWindow: 1_000_000, maxTokens: 16_384 }] });
    modelRuntime.registerNativeProvider(faux.provider);
    const created = await pi.createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel(),
      thinkingLevel: 'off', resourceLoader, settingsManager, sessionManager: pi.SessionManager.inMemory(cwd),
      sessionStartEvent: { type: 'session_start', reason: 'startup' } });
    session = created.session;
    assert.deepEqual(created.extensionsResult.errors, []);
    // An SDK host that stays open, like RPC: print waits for jobs before returning
    // the turn, which would prevent the harness from releasing the return barrier.
    await session.bindExtensions({ mode: 'rpc', onError: (error) => extensionErrors.push(error) });
    const infos = session.getAllTools();
    for (const name of ['edit', 'write', 'read', 'bash', 'job_status']) assert.ok(session.getActiveToolNames().includes(name), name);
    report.surface = Object.fromEntries(infos.filter((t) => ['edit', 'write', 'read', 'bash', 'job_status'].includes(t.name))
      .map((t) => [t.name, t.sourceInfo?.path?.replace(`${product}/`, '')]));
    for (const name of ['edit', 'write', 'bash', 'job_status']) assert.match(report.surface[name] ?? '', /third-party/u);
    assert.match(JSON.stringify(infos.find((t) => t.name === 'edit')), /then_run/u);

    const call = createCaller({ session, faux, run, fauxAssistantMessage, fauxToolCall, onCall: () => { calls++; } });

    function record(name, r, checks, metrics = {}) {
      const item = { name, checks: Object.fromEntries(Object.entries(checks).map(([key, value]) => [key, Boolean(value)])),
        metrics: { modelBytes: Buffer.byteLength(r.modelText), modelChars: r.modelText.length, ...metrics } };
      report.cases.push(item);
      const failed = Object.keys(checks).filter((k) => !checks[k]);
      console.log(`${failed.length ? 'FAIL' : 'PASS'} ${name}${failed.length ? ': ' + failed.join(', ') : ''}`);
    }

    const literal = '@meeting notes.md';
    const spaced = '@meeting\u3000notes.md';
    writeFileSync(literal, 'original\n');
    const fallback = await call('fusion-fallback', 'edit', edit(spaced, [replace('original', 'changed')],
      { command: `grep -x changed ${quoted(literal)} && touch fallback-ran` }));
    record('fusion-fallback', fallback, { success: !fallback.isError, ran: existsSync('fallback-ran'),
      actualPath: fallback.details?.patch?.includes(literal) && !existsSync(spaced) });
    const exact = await call('fusion-literal', 'write', { path: spaced, content: 'literal\n',
      then_run: { command: `grep -x literal ${quoted(spaced)} && touch literal-ran` } });
    record('fusion-literal', exact, { success: !exact.isError, ran: existsSync('literal-ran'),
      separate: readFileSync(literal, 'utf8') === 'changed\n' && existsSync(spaced) });

    const small = 'precise.txt';
    writeFileSync(small, headers + 'OLD-ONE\nkeep\nOLD-TWO\n');
    const s = await call('edit-small', 'edit', edit(small, [replace('OLD-ONE', 'NEW-ONE'), replace('OLD-TWO', 'NEW-TWO')]));
    record('edit-small', s, { success: !s.isError, file: readFileSync(small, 'utf8') === headers + 'NEW-ONE\nkeep\nNEW-TWO\n',
      modelDiff: numbered(s.modelText, 12, 'OLD-ONE', 'NEW-ONE') && numbered(s.modelText, 14, 'OLD-TWO', 'NEW-TWO'),
      detailsDiff: numbered(s.details?.diff ?? '', 12, 'OLD-ONE', 'NEW-ONE') && numbered(s.details?.diff ?? '', 14, 'OLD-TWO', 'NEW-TWO'),
      patch: s.details?.patch?.includes('@@') && s.details.patch.includes('-OLD-TWO\n+NEW-TWO'), firstChangedLine: s.details?.firstChangedLine === 12 });

    const oldLong = 'LONG-OLD\n';
    const long = Array.from({ length: 180 }, (_, i) => `LONG-${String(i).padStart(3, '0')} ${'界'.repeat(22)}`).join('\n') + '\n';
    writeFileSync('long.txt', headers + oldLong);
    const l = await call('edit-long', 'edit', edit('long.txt', [replace(oldLong, long)]));
    const longRows = long.trimEnd().split('\n');
    record('edit-long', l, { success: !l.isError, file: readFileSync('long.txt', 'utf8') === headers + long,
      modelDiff: numbered(l.modelText, 12, 'LONG-OLD', long.split('\n')[0]), capped: l.modelText.length <= 3000,
      omission: /truncat|omitt|omission|省略|截断|…|^\s*\.\.\.\s*$/imu.test(l.modelText.slice(Math.max(0, l.modelText.indexOf(longRows[0])))) &&
        longRows.some((row) => !l.modelText.includes(row)),
      detailsDiff: numbered(l.details?.diff ?? '', 12, 'LONG-OLD', longRows[0]) && longRows.every((row) => l.details.diff.includes(row)),
      patch: l.details?.patch?.includes(`-LONG-OLD\n${longRows.map((line) => '+' + line).join('\n')}`), firstChangedLine: l.details?.firstChangedLine === 12 },
    { diffChars: l.details?.diff?.length ?? 0, patchChars: l.details?.patch?.length ?? 0 });

    const before = readFileSync(small, 'utf8');
    const bad = await call('edit-no-match', 'edit', edit(small, [replace('NEW-ONE', 'MUST-NOT-WRITE'), replace('MISSING', 'NOT-THERE')], { command: 'touch bad-ran' }));
    record('edit-no-match', bad, { error: bad.isError, diagnostic: /could not find|not found|no match/u.test(bad.modelText.toLowerCase()),
      noSuccessDiff: !bad.details?.diff && !/^\s*\+\s*\d+\s+MUST-NOT-WRITE/mu.test(bad.modelText),
      noApplyReceipt: !bad.details?.actionFusion, unchanged: readFileSync(small, 'utf8') === before, skipped: !existsSync('bad-ran') });

    for (const [name, from, to, command, followup, timeout] of [
      ['fusion-ok', 'NEW-ONE', 'FUSE-OK', "grep -x FUSE-OK precise.txt && printf 'checked\\n'", 'succeeded'],
      ['fusion-nonzero', 'FUSE-OK', 'FUSE-FAIL', "grep -x FUSE-FAIL precise.txt && printf 'check-failed\\n'; exit 19", 'failed'],
      ['fusion-timeout', 'FUSE-FAIL', 'FUSE-TIMEOUT', 'grep -x FUSE-TIMEOUT precise.txt && sleep 4 && touch timed-ran', 'failed', 0.25],
    ]) {
      const r = await call(name, 'edit', edit(small, [replace(from, to)], { command, ...(timeout && { timeout }) }));
      const action = r.details?.actionFusion;
      record(name, r, { errorState: r.isError === (followup === 'failed'),
        file: readFileSync(small, 'utf8') === before.replace('NEW-ONE', to),
        modelDiff: numbered(r.modelText, 12, from, to), detailsDiff: numbered(r.details?.diff ?? '', 12, from, to),
        applied: action?.version === 1 && action.mutation === 'applied' && action.followup === followup,
        commandSawNewFile: r.modelText.split('\n').includes(to),
        followupStatus: timeout ? /timed out/u.test(r.modelText) && !/moved to the background/u.test(r.modelText) && !existsSync('timed-ran')
          : (followup === 'failed' ? /check-failed[\s\S]*exit(?:ed with)? code 19/u : /checked/u).test(r.modelText) });
    }

    for (const [name, compact, n, width] of [
      ['bash-default-lines', false, 4500, 2], ['bash-default-bytes', false, 160, 900],
      ['bash-compact-lines', true, 180, 2], ['bash-compact-bytes', true, 40, 500],
    ]) {
      const rows = [markers.first, ...Array.from({ length: n }, (_, i) => `row${i} ${'x'.repeat(width)}`), markers.last];
      rows[n >> 1] = markers.middle;
      const expected = rows.join('\n') + '\n';
      writeFileSync(`${name}.fixture`, expected);
      const r = await call(name, 'bash', { command: `cat ${name}.fixture >&2; exit 7`, compact });
      const out = r.structuredContent;
      const maxLines = compact ? 80 : 2000;
      const maxBytes = (compact ? 8 : 50) * 1024;
      const excerptRows = r.modelText.split('\n').filter((line) => /^(row\d+ |[x]+$|ERROR_|MIDDLE_)/u.test(line));
      const path = bashLogPath(r);
      const file = readRunFile(run, path);
      record(name, r, { first: r.modelText.includes(markers.first), last: r.modelText.includes(markers.last),
        order: r.modelText.includes(markers.first) && r.modelText.indexOf(markers.first) < r.modelText.indexOf(markers.last),
        omission: !r.modelText.includes(markers.middle) && /showing|omitt|omission|truncat|省略|截断|…|^\s*\.\.\.\s*$/imu.test(r.modelText),
        errorStatus: r.isError && out?.exit_code === 7 && /exit(?:ed with)? code 7/u.test(r.modelText),
        caps: excerptRows.length <= maxLines && Buffer.byteLength(excerptRows.join('\n')) <= maxBytes && Buffer.byteLength(r.modelText) <= maxBytes + 1024,
        advertisedFile: Boolean(path && r.modelText.includes(path)), exactFile: file?.equals(Buffer.from(expected)),
        structured: typeof out?.output === 'string' && (compact
          ? out.truncated === true && out.full_output_path === path && out.output.includes(markers.first) && out.output.includes(markers.last) &&
            out.output.trimEnd().split('\n').length <= maxLines && Buffer.byteLength(out.output) <= maxBytes
          : out.truncated === false && out.output === expected),
      }, { visibleRows: excerptRows.length, structuredBytes: Buffer.byteLength(out?.output ?? ''), expectedBytes: Buffer.byteLength(expected), fullBytes: file?.length ?? 0,
        expectedSha256: sha(expected), fullSha256: file && sha(file) });
    }

    for (const compact of [false, true]) {
      const name = compact ? 'progress-compact' : 'progress-default';
      // Force a full log while keeping the redraw inside the visible tail.
      const expected = 'filler\n'.repeat(2100) + progress;
      writeFileSync(`${name}.fixture`, expected);
      const r = await call(name, 'bash', { command: `cat ${name}.fixture`, compact });
      const file = readRunFile(run, bashLogPath(r));
      record(name, r, { success: !r.isError && r.structuredContent?.exit_code === 0,
        lastFrame: /WORK 100%\nprogress-after/u.test(r.modelText), oldFramesAbsent: !/WORK (10|60)%/u.test(r.modelText),
        noControls: !/[\r\x1b]/u.test(r.modelText), exactFile: file?.equals(Buffer.from(expected)) }, { fullBytes: file?.length ?? 0 });
    }

    // Keep alias controls independent of the edit/fusion feature cases.
    writeFileSync('read-fixture.txt', 'READ-OK\n');
    for (const [name, tool, args, value, file] of [
      ['canonical-bash', 'bash', { command: "printf 'SHORT-OK\\n'", compact: true }, 'SHORT-OK'],
      ['alias-cmd', 'bash', { cmd: 'printf CMD-OK' }, 'CMD-OK'],
      ['canonical-read', 'read', { path: 'read-fixture.txt' }, 'READ-OK'],
      ['alias-read', 'read', { file_path: 'read-fixture.txt' }, 'READ-OK'],
      ['canonical-write', 'write', { path: 'canonical.txt', content: 'canonical\n' }, null, 'canonical.txt'],
      ['alias-write', 'write', { file_path: 'alias.txt', content: 'alias\n' }, null, 'alias.txt'],
      ['legacy-edit', 'edit', { path: 'legacy-edit.txt', oldText: 'OLD', newText: 'NEW' }, null, 'legacy-edit.txt'],
      ['alias-edit-path', 'edit', { file_path: 'alias-edit-path.txt', edits: [replace('OLD', 'NEW')] }, null, 'alias-edit-path.txt'],
      ['alias-edit-pair', 'edit', { path: 'alias-edit-pair.txt', old_string: 'OLD', new_string: 'NEW' }, null, 'alias-edit-pair.txt'],
      ['alias-edit-combined', 'edit', { file_path: 'alias-edit-combined.txt', old_string: 'OLD', new_string: 'NEW' }, null, 'alias-edit-combined.txt'],
    ]) {
      if (tool === 'edit') writeFileSync(file, 'OLD\n');
      const r = await call(name, tool, args);
      record(name, r, { success: !r.isError, ...(tool === 'read' && { output: r.modelText.trimEnd() === value }),
        ...(file && { exactFile: existsSync(file) && readFileSync(file, 'utf8') === (args.content ?? 'NEW\n') }),
        ...(tool === 'bash' && { exactOutput: r.modelText.trimEnd() === value && r.structuredContent?.output?.trimEnd() === value &&
          r.structuredContent.truncated === false && r.structuredContent.exit_code === 0 }),
      });
    }

    writeFileSync('job-fixture.mjs', jobScript);
    const bg = await call('background-handoff', 'bash', { command: `${quoted(process.execPath)} job-fixture.mjs`, timeout: 1 });
    const jobId = bg.modelText.match(/\bjob\d+\b/u)?.[0];
    const unReleased = !existsSync('release-job') && !bg.modelText.includes('BG-END');
    if (jobId) {
      let notify;
      const notification = new Promise((res) => { notify = res; });
      const unsubscribe = session.subscribe((e) => {
        if (e.type === 'message_end' && e.message.customType === 'background-job' && String(e.message.content).includes(jobId)) notify(e.message.content);
      });
      let timer;
      let message;
      try {
        writeFileSync('release-job', 'go\n');
        message = await Promise.race([notification, new Promise((res) => { timer = setTimeout(res, 5000); })]);
        await session.waitForIdle();
      } finally { clearTimeout(timer); unsubscribe(); }
      const status = await call('background-status', 'job_status', { id: jobId });
      const path = bg.modelText.match(/^log: (.+)$/mu)?.[1];
      const file = readRunFile(run, path);
      record('background-handoff', bg, { returnedEarly: !bg.isError && unReleased && bg.modelText.includes('BG-START'),
        notified: typeof message === 'string' && message.includes('exit 23') && message.includes('BG-END'),
        status: !status.isError && status.modelText.includes('exit 23') && status.modelText.includes('BG-END'),
        exactLog: file?.toString() === 'BG-START\nBG-END\n', privateLog: Boolean(file && (statSync(path).mode & 0o777) === 0o600 && (statSync(dirname(path)).mode & 0o777) === 0o700),
      }, { completionMessage: message ?? null, fullBytes: file?.length ?? 0 });
    } else {
      record('background-handoff', bg, { returnedJobId: false });
    }
  } catch (error) {
    report.infrastructureError = error.stack ?? String(error);
  } finally {
    if (session) {
      try { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); }
      catch (error) { extensionErrors.push(String(error)); }
      finally { session.dispose(); }
    }
    report.runtime.fauxCalls = faux?.state.callCount ?? 0;
    report.runtime.toolCalls = calls;
    report.runtime.fetchAttempts = networkAttempts;
    report.runtime.extensionErrors = extensionErrors;
    if (extensionErrors.length || networkAttempts) report.infrastructureError ??= 'Extension errors or attempted network access';
    report.totals = { passed: report.cases.filter((c) => Object.values(c.checks).every(Boolean)).length, cases: report.cases.length };
    report.totals.failed = report.totals.cases - report.totals.passed;
    writeFileSync(join(run, 'report.json'), JSON.stringify(report, (_k, v) => v ?? null, 2) + '\n', { mode: 0o600 });
    if (report.infrastructureError) console.error(report.infrastructureError);
    console.log(`${report.totals.passed}/${report.totals.cases} cases passed`);
    process.exitCode = report.infrastructureError ? 2 : report.totals.failed ? 1 : 0;
  }
}
