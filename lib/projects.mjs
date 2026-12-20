// Map a session's working directory to the project it belongs to.
//
// Agents record the cwd they were launched in, which is often a git worktree
// or a subdirectory of the repo. Grouping by raw cwd would split one project
// into dozens of entries, so we walk up to the enclosing git repository and
// fold linked worktrees back into the main checkout.

import fs from 'node:fs';
import path from 'node:path';
import { HOME, tildify } from './util.mjs';

let cache = new Map();
let cachedAt = 0;
const TTL_MS = 60_000;

const WORKTREE_DIR = /^(?:\.worktrees|\.claude\/worktrees|worktrees)\/([^/]+)(?:\/(.*))?$/;

function resolve(cwd) {
  const start = path.resolve(cwd);
  let dir = start;
  // Never treat $HOME (or /) itself as the repo for things beneath it: a
  // dotfiles repo in ~ would otherwise swallow every project.
  while (dir !== HOME && dir !== path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    let st = null;
    try {
      st = fs.statSync(dotGit);
    } catch {
      /* not a repo root (or the directory is gone) — keep walking up */
    }
    if (st?.isDirectory()) return describe(dir, start, null);
    if (st?.isFile()) {
      // Linked worktree: ".git" is a file pointing into <main>/.git/worktrees/<name>.
      try {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (m) {
          const gitDir = path.resolve(dir, m[1].trim());
          const w = /^(.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(gitDir);
          if (w) return describe(w[1], start, dir);
        }
      } catch {
        /* unreadable — treat as its own root */
      }
      return describe(dir, start, null);
    }
    dir = path.dirname(dir);
  }
  return { root: start, sub: '', worktree: false };
}

function describe(root, cwd, worktreeDir) {
  if (worktreeDir) {
    const deeper = path.relative(worktreeDir, cwd);
    return { root, sub: path.basename(worktreeDir) + (deeper ? '/' + deeper : ''), worktree: true };
  }
  const rel = path.relative(root, cwd);
  const m = WORKTREE_DIR.exec(rel);
  // A deleted worktree leaves no .git file behind; recognise it by location.
  if (m) return { root, sub: m[1] + (m[2] ? '/' + m[2] : ''), worktree: true };
  return { root, sub: rel, worktree: false };
}

/** -> { root, sub, worktree } where root is the project key. */
export function resolveProject(cwd) {
  if (!cwd) return { root: '', sub: '', worktree: false };
  const now = Date.now();
  if (now - cachedAt > TTL_MS) {
    cache = new Map();
    cachedAt = now;
  }
  let hit = cache.get(cwd);
  if (!hit) {
    try {
      hit = resolve(cwd);
    } catch {
      hit = { root: cwd, sub: '', worktree: false };
    }
    cache.set(cwd, hit);
  }
  return hit;
}

export function projectName(root) {
  if (!root) return '(unknown)';
  if (root === HOME) return 'Home folder';
  return path.basename(root) || root;
}

export function projectPath(root) {
  return root ? tildify(root) : '';
}
