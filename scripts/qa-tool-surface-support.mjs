import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
export const sha = (value) => createHash('sha256').update(value).digest('hex');
export const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;
export const textOf = (blocks) => blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');

export const numbered = (text, line, oldText, newText) => {
  const rows = text.split('\n');
  return [['-', oldText], ['+', newText]].every(([sign, value]) => rows.some((row) => {
    const m = /^\s*([-+])\s*(\d+)\s+(.+)$/u.exec(row);
    return m?.[1] === sign && Number(m[2]) === line && m[3] === value;
  }));
};

export function createCaller({ session, faux, run, fauxAssistantMessage, fauxToolCall, onCall }) {
  return async function call(name, tool, args) {
    onCall();
    let end;
    let seen;
    const unsubscribe = session.subscribe((e) => {
      if (e.type === 'tool_execution_end' && e.toolCallId === name) end = e;
    });
    const done = fauxAssistantMessage('fixture complete');
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall(tool, structuredClone(args), { id: name })], { stopReason: 'toolUse' }),
      (ctx) => {
        seen = ctx.messages.findLast((m) => m.role === 'toolResult' && m.toolCallId === name);
        return done;
      },
      done, // one optional wake turn from the real background completion
    ]);
    try { await session.prompt(`Offline fixture: ${name}`); } finally { unsubscribe(); }
    assert.ok(end && seen && seen.toolName === tool, `missing SDK result or faux provider readback: ${name}`);
    assert.equal(seen.isError, end.isError, name);
    const result = { modelText: textOf(seen.content), isError: seen.isError,
      details: end.result.details, structuredContent: end.result.structuredContent };
    writeFileSync(join(run, `${name}.json`), JSON.stringify({ tool, args, ...result }, null, 2) + '\n', { mode: 0o600 });
    return result;
  };
}

export function bashLogPath(r) {
  return r.details?.fullOutputPath ?? r.structuredContent?.full_output_path ?? r.modelText.match(/\/[^\n\]]+\.log/u)?.[0];
}

export function readRunFile(run, path) {
  // A bad result cannot trick the test into opening an unrelated file.
  if (!path || !resolve(path).startsWith(join(run, 'tmp') + sep) || !existsSync(path)) return undefined;
  const real = realpathSync(path);
  if (!real.startsWith(join(run, 'tmp') + sep)) return undefined;
  const s = statSync(real);
  return s.isFile() && s.size <= 2_000_000 ? readFileSync(real) : undefined;
}
