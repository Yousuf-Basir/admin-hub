import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { duSizes, processes, removeOneFilesystem, defaultProjectRoots } from '../lib/portable.js';

const fake = (outputs) => async (bin, args) => ({ stdout: outputs[bin] ?? '', stderr: '', code: 0, args });

test('macOS: processes from ps + lsof (full exe path, working folder)', async () => {
  const exec = fake({
    ps: '    1     0 /sbin/launchd\n  501     1 /opt/homebrew/Cellar/node/24.1.0/bin/node\n  777   501 /bin/zsh\n',
    lsof: 'p1\nfcwd\nn/\np501\nfcwd\nn/Users/alice/Projects/shop\np777\nfcwd\nn/Users/alice/Projects/shop/src\n',
  });
  const list = await processes(exec, 'darwin');
  assert.deepEqual(list.find((p) => p.pid === 501), { pid: 501, ppid: 1, cgroup: '', comm: 'node', exe: '/opt/homebrew/Cellar/node/24.1.0/bin/node', cwd: '/Users/alice/Projects/shop' });
  assert.equal(list.find((p) => p.pid === 777).comm, 'zsh');
});

test('macOS: du -k output in bytes; missing paths 0', async () => {
  const exec = async (bin, args) => { assert.deepEqual(args.slice(0, 4), ['-s', '-k', '-x', '--']); return { stdout: '12\t/a b/c\n3\t/d\n', code: 0 }; };
  const m = await duSizes(exec, ['/a b/c', '/d', '/missing'], 'darwin');
  assert.deepEqual([...m.values()], [12 * 1024, 3 * 1024, 0]);
});

test('removeOneFilesystem deletes a tree on one filesystem', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portable-')));
  fs.mkdirSync(path.join(root, 'x/y/z'), { recursive: true });
  fs.writeFileSync(path.join(root, 'x/y/z/f'), 'a');
  fs.symlinkSync('/etc', path.join(root, 'x/link')); // a symlink is removed, never followed
  removeOneFilesystem(path.join(root, 'x'));
  assert.equal(fs.existsSync(path.join(root, 'x')), false);
  assert.ok(fs.existsSync('/etc'));
  fs.rmSync(root, { recursive: true });
});

test('default project folders per platform', () => {
  assert.deepEqual(defaultProjectRoots('linux'), ['/root/projects', '/projects']);
  assert.ok(Array.isArray(defaultProjectRoots('darwin')));
});

test('both modules carry the same portable.js', () => {
  const here = fs.readFileSync(new URL('../lib/portable.js', import.meta.url), 'utf8');
  const other = fs.readFileSync(new URL('../../../disk-cleanup/service/lib/portable.js', import.meta.url), 'utf8');
  assert.equal(other, here);
});
