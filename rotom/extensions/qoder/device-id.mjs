import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { QoderError } from './auth.mjs';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// The Qoder device id identifies this installation, not a login. The account
// binding digest is keyed by it, so minting a fresh one per login turns a
// re-login of the same account into an "account changed" error for every
// existing session. Persist it once and never rotate it:
//  - first use of a credential already in the store adopts its machine id, so
//    upgrading does not orphan sessions that are bound to it;
//  - otherwise the id is minted once on the first fresh login and reused.
// Deleting the file is the only way to rotate it, and that is exactly a new
// installation identity for Qoder: existing sessions then need a new session.
export function createQoderDeviceIdentity(agentDir) {
  if (typeof agentDir !== 'string' || !isAbsolute(agentDir) || resolve(agentDir) !== agentDir) throw new QoderError('oauth_device_id_unavailable');
  const file = join(agentDir, 'qoder-device-id');
  let pending;

  const ours = stat => !process.getuid || stat.uid === process.getuid();

  // Pi and other tools create the agent directory with the default mode, so a
  // fresh `~/.pi/agent` is 0755 and a first login would fail over a directory the
  // user never chose to expose. Tighten a path that is provably ours and re-check
  // it; a symlink, a foreign owner or a chmod that did not take still fails closed.
  // This never widens anything and never mints a new identity.
  const tighten = async (path, before, mode) => {
    if (!(before.mode & 0o077)) return before;
    if (!ours(before)) throw new QoderError('oauth_device_id_unavailable');
    try { await chmod(path, mode); } catch { throw new QoderError('oauth_device_id_unavailable'); }
    const after = await lstat(path);
    if ((after.mode & 0o077) || !ours(after) || after.isSymbolicLink() ||
        after.dev !== before.dev || after.ino !== before.ino) throw new QoderError('oauth_device_id_unavailable');
    return after;
  };

  const checkDir = async () => {
    let before;
    try { before = await lstat(agentDir); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new QoderError('oauth_device_id_unavailable');
      // A clean machine has no agent directory: Pi only makes it when it writes
      // settings or credentials, which a first login has not done yet. Create it
      // private instead of failing, then validate it like any other path.
      try { await mkdir(agentDir, { recursive: true, mode: 0o700 }); } catch { throw new QoderError('oauth_device_id_unavailable'); }
      try { before = await lstat(agentDir); } catch { throw new QoderError('oauth_device_id_unavailable'); }
    }
    if (!before.isDirectory() || before.isSymbolicLink() || !ours(before) || await realpath(agentDir) !== agentDir) throw new QoderError('oauth_device_id_unavailable');
    await tighten(agentDir, before, 0o700);
  };

  const read = async () => {
    let before, handle;
    try { before = await lstat(file); }
    catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw new QoderError('oauth_device_id_unavailable');
    }
    if (!before.isFile() || before.isSymbolicLink() || !ours(before)) throw new QoderError('oauth_device_id_unavailable');
    if (await realpath(file) !== file) throw new QoderError('oauth_device_id_unavailable');
    before = await tighten(file, before, 0o600);
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()) || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > 64) throw new QoderError('oauth_device_id_unavailable');
      const value = (await handle.readFile('utf8')).trim();
      if (!UUID.test(value)) throw new QoderError('oauth_device_id_unavailable');
      return value;
    } catch (error) {
      if (error instanceof QoderError) throw error;
      throw new QoderError('oauth_device_id_unavailable');
    } finally { await handle?.close(); }
  };

  const create = async machineId => {
    let handle;
    try {
      await checkDir();
      handle = await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      if (error instanceof QoderError) throw error;
      // A concurrent writer (another process) won the race; use its id instead
      // of overwriting an installation identity that a session may already use.
      if (error.code === 'EEXIST') {
        const existing = await read();
        if (existing) return existing;
      }
      throw new QoderError('oauth_device_id_unavailable');
    }
    try {
      await handle.writeFile(`${machineId}\n`);
      await handle.sync();
    } catch { throw new QoderError('oauth_device_id_unavailable'); }
    finally { await handle.close(); }
    return machineId;
  };

  const settle = resolveValue => {
    if (!pending) {
      pending = (async () => resolveValue(await read()))().catch(error => { pending = undefined; throw error; });
    }
    return pending;
  };

  return {
    // Stable installation id, minted once on first use.
    get: () => settle(existing => existing ?? create(randomUUID())),
    // A credential already in the store defines this installation's device id.
    // Never replaces an existing id, so a login cannot silently rotate it.
    adoptExisting: machineId => UUID.test(machineId ?? '') ? settle(existing => existing ?? create(machineId)) : Promise.resolve(),
  };
}
