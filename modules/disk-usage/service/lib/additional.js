import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const sourceId = /^[a-z0-9][a-z0-9_-]{0,39}$/;

// Only host operators can supply SSH aliases and mountpoints. Grafana admins select IDs, not commands.
export function loadSources(file) {
  if (!file) return {};
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid additional disk sources');
  return Object.fromEntries(Object.entries(raw).map(([id, { host, mount }]) => {
    if (!sourceId.test(id) || (host !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(host)) ||
        typeof mount !== 'string' || !/^\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]*$/.test(mount) ||
        mount.split('/').some((p) => p === '.' || p === '..') || (mount !== '/' && mount.endsWith('/'))) {
      throw Error('Invalid additional disk source ID, SSH alias, or mountpoint');
    }
    return [id, { host, mount }];
  }));
}

export async function readFilesystem({ host, mount }) {
  const args = ['-P', '-k', mount];
  const { stdout } = await run(host ? '/usr/bin/ssh' : '/bin/df', host ? [
    '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=5', '-oClearAllForwardings=yes',
    '-oForwardAgent=no', '-oForwardX11=no', '-oRequestTTY=no', '--', host, '/bin/df', ...args,
  ] : args, { timeout: 8000, maxBuffer: 16384, env: { ...process.env, LC_ALL: 'C' } });
  // Check the returned mount, not just the path argument: a missing mount must not show another disk's usage.
  const row = stdout.trim().split('\n').at(-1)?.match(/^.*?\s+\d+\s+(\d+)\s+(-?\d+)\s+\d+%\s+(.+)$/);
  if (!row || row[3] !== mount) throw Error('Disk mount not found');
  const used = Number(row[1]) * 1024, available = Math.max(0, Number(row[2])) * 1024;
  if (!Number.isSafeInteger(used + available) || used + available === 0) throw Error('Invalid filesystem sizes');
  return { used, available };
}
