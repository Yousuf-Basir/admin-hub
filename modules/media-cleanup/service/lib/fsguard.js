import { realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

// Media containers see the host's /srv/media-data as /data.
export function createFsGuard({ mediaRoot = '/srv/media-data', dataPrefix = '/data', roots }) {
  // Resolved once, so a media folder reached through a symlinked parent (macOS /var -> /private/var, /Volumes, …)
  // works; a symlink swapped in later is still refused below.
  const root = (() => { try { return realpathSync(path.resolve(mediaRoot)); } catch { return path.resolve(mediaRoot); } })();
  const allowed = roots.map((r) => path.join(root, r));
  const inside = (p, r) => p.startsWith(r + path.sep);
  const within = (p, r) => p === r || inside(p, r);

  function host(p) {
    if (typeof p !== 'string' || !p.startsWith('/')) throw new Error('Absolute media path required');
    const resolved = path.posix.normalize(p);
    if (resolved === dataPrefix) return root;
    if (resolved.startsWith(dataPrefix + '/')) return path.join(root, resolved.slice(dataPrefix.length + 1));
    return path.resolve(resolved);
  }

  // Deletable paths are strict descendants of an approved root; the roots themselves never are.
  const deletable = (p) => allowed.some((r) => inside(p, r));

  async function safe(p) {
    if (!deletable(p)) throw new Error(`Path is outside the approved media folders: ${display(p)}`);
    if ((await fs.realpath(root)) !== root) throw new Error('Media root must not be a symlink');
    let current = root;
    for (const part of path.relative(root, p).split(path.sep)) {
      current = path.join(current, part);
      let st;
      try { st = await fs.lstat(current); } catch (e) { if (e.code === 'ENOENT') break; throw e; }
      if (st.isSymbolicLink()) throw new Error(`Symlink refused: ${display(current)}`);
    }
    return p;
  }

  // All regular files below p (or p itself), with the identity needed to detect hardlinks and changes.
  async function tree(p) {
    await safe(p);
    let st;
    try { st = await fs.lstat(p); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    if (st.isDirectory()) {
      const out = [];
      for (const name of (await fs.readdir(p)).sort()) out.push(...await tree(path.join(p, name)));
      return out;
    }
    if (!st.isFile()) throw new Error(`Not a regular file: ${display(p)}`);
    return [{ path: p, dev: st.dev, ino: st.ino, size: st.size, blocks: st.blocks, mtimeMs: st.mtimeMs, nlink: st.nlink }];
  }

  async function exists(p) {
    try { await fs.lstat(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }

  async function children(dir) {
    try {
      if ((await fs.realpath(dir)) !== dir) throw new Error(`Symlink media folder refused: ${display(dir)}`);
      return (await fs.readdir(dir)).sort().map((n) => path.join(dir, n));
    } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  }

  const display = (p) => (within(p, root) ? path.relative(root, p) || '.' : p);

  return { root, allowed, inside, within, host, deletable, safe, tree, exists, children, display };
}

export const inodeKey = (f) => `${f.dev}:${f.ino}`;
