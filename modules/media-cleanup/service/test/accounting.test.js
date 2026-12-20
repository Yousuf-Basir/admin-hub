import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as inventory from '../lib/inventory.js';

test('remote allocation counts links once but keeps distinct equal-size files and local identities', () => {
  const files = ['library', 'torrent', 'copy'].map((name, ino) => ({ path: `/mount/${name}`, dev: 1, ino, nlink: 1, blocks: 8, size: 100, mtimeMs: 2000 }));
  const rows = files.map((f, i) => [f.path.slice(7), 100, 2, 4, i === 2 ? 10 : 9, i === 2 ? 1 : 2, 16]);
  inventory.applyAllocation(files, '/mount', rows);
  assert.deepEqual(inventory.measure(files), { sizeBytes: 16384, reclaimableBytes: 16384 });
  assert.equal(inventory.measure(files.slice(0, 1)).reclaimableBytes, 0);
  assert.deepEqual(files.map(f => f.ino), [0, 1, 2]);
});
