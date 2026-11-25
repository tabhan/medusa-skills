// Medusa project root detection: the ONE implementation shared by the atlas CLI, every hook and setup.
// A project is the nearest directory with medusa-config.* (the backend), or a workspace whose package.json depends on
// @medusajs/medusa. Its root is the workspace root: the topmost ancestor that declares the backend as a workspace member
// (package.json `workspaces`, pnpm-workspace.yaml) or is the git toplevel; the climb never passes a .git directory.
// There is no cwd fallback: outside a Medusa project the answer is null.
import fs from 'node:fs';
import path from 'node:path';

const CONFIG_RE = /^medusa-config\.(ts|js|mjs|cjs)$/;
const LOCKS = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const hasGit = (dir) => fs.existsSync(path.join(dir, '.git'));
const hasLock = (dir) => LOCKS.some((f) => fs.existsSync(path.join(dir, f)));

export const hasConfig = (dir) => { try { return fs.readdirSync(dir).some((f) => CONFIG_RE.test(f)); } catch { return false; } };
export function findConfig(dir) {
  for (const n of ['medusa-config.ts', 'medusa-config.js', 'medusa-config.mjs', 'medusa-config.cjs']) if (fs.existsSync(path.join(dir, n))) return path.join(dir, n);
  return null;
}

/** True when the directory's package.json depends on @medusajs/medusa. */
export function dependsOnMedusa(dir) {
  const pj = readJson(path.join(dir, 'package.json'));
  return !!pj && ['dependencies', 'devDependencies', 'peerDependencies'].some((k) => pj[k] && pj[k]['@medusajs/medusa']);
}
const isMedusaDir = (dir) => hasConfig(dir) || dependsOnMedusa(dir);

function workspaceGlobs(dir) {
  const pj = readJson(path.join(dir, 'package.json'));
  let g = pj && pj.workspaces;
  if (g && !Array.isArray(g)) g = g.packages;
  const globs = Array.isArray(g) ? g.filter((x) => typeof x === 'string') : [];
  try {
    for (const line of fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8').split('\n')) {
      const m = /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(line);
      if (m && !m[1].startsWith('!')) globs.push(m[1]);
    }
  } catch { /* no pnpm workspace */ }
  return globs;
}

function globMatches(glob, rel) {
  const g = glob.replace(/^\.\//, '').replace(/\/+$/, '').split('/');
  const r = rel.split('/');
  const go = (i, j) => {
    if (i === g.length) return j === r.length;
    if (g[i] === '**') return go(i + 1, j) || (j < r.length && go(i, j + 1));
    if (j >= r.length) return false;
    const re = new RegExp('^' + g[i].replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$');
    return re.test(r[j]) && go(i + 1, j + 1);
  };
  return go(0, 0);
}

/** Does `dir` declare `backend` (or an ancestor of it) as a workspace member? */
const declaresMember = (dir, backend) => {
  const rel = path.relative(dir, backend).split(path.sep).join('/');
  return rel !== '' && !rel.startsWith('..') && workspaceGlobs(dir).some((g) => globMatches(g, rel));
};

/** Topmost qualifying ancestor (inclusive) of the backend; never climbs past the git toplevel; the backend itself when none. */
export function workspaceRoot(backend) {
  let best = backend;
  for (let d = backend, prev = ''; d !== prev; prev = d, d = path.dirname(d)) {
    if (d === backend || declaresMember(d, backend) || (hasGit(d) && (hasLock(d) || workspaceGlobs(d).length))) best = d;
    if (hasGit(d)) break;
  }
  return best;
}

const isBoundary = (dir) => hasGit(dir) || hasLock(dir) || workspaceGlobs(dir).length > 0;

function backendBelow(dir) {
  const cfg = readJson(path.join(dir, '.medusa-ai', 'config.json'));
  if (cfg && typeof cfg.backend === 'string' && isMedusaDir(path.join(dir, cfg.backend))) return path.join(dir, cfg.backend);
  if (hasConfig(dir)) return dir;
  for (const test of [hasConfig, dependsOnMedusa]) {
    for (const group of ['apps', 'packages']) {
      const base = path.join(dir, group);
      if (!isDir(base)) continue;
      for (const n of fs.readdirSync(base).sort()) if (isDir(path.join(base, n)) && test(path.join(base, n))) return path.join(base, n);
    }
  }
  return dependsOnMedusa(dir) ? dir : null;
}

/** realpath of the nearest existing ancestor + the not-yet-existing remainder (new files resolve through symlinked dirs). */
export function realNearest(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { /* climb */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.push(path.basename(cur)); cur = up;
  }
}

/** {backend, root} for the Medusa project containing `start` (file or dir), or null. Climbs only to the first project boundary. */
export function findProject(start) {
  if (!start) return null;
  let d = realNearest(start);
  try { if (!fs.statSync(d).isDirectory()) d = path.dirname(d); } catch { d = path.dirname(d); }
  for (let prev = ''; d !== prev; prev = d, d = path.dirname(d)) {
    const cfg = readJson(path.join(d, '.medusa-ai', 'config.json'));
    if (cfg && typeof cfg.backend === 'string' && isMedusaDir(path.join(d, cfg.backend))) { const b = path.join(d, cfg.backend); return { backend: b, root: workspaceRoot(b) }; }
    if (hasConfig(d)) return { backend: d, root: workspaceRoot(d) };
    if (isBoundary(d)) {
      const b = backendBelow(d);
      return b ? { backend: b, root: workspaceRoot(b) } : null;
    }
    if (dependsOnMedusa(d)) return { backend: d, root: workspaceRoot(d) };
  }
  return null;
}

// ---- index generations: `<base>/current` is a pointer file naming `gen/<id>`; no symlinks (WSL/Windows) ----
export const GEN_DIR = 'gen';
export const CURRENT = 'current';
const GEN_REF = /^gen\/[\w.-]+$/;

/** The generation dir `<base>/current` points to (read once per query), or `base` itself for a flat or unreadable pointer. */
export function resolveGeneration(base) {
  try {
    const ref = fs.readFileSync(path.join(base, CURRENT), 'utf8').trim();
    const dir = path.join(base, ref);
    if (GEN_REF.test(ref) && isDir(dir)) return dir;
  } catch { /* flat index */ }
  return base;
}

/** The index base (lock, failure and kick files live there) of a base or a generation dir. */
export function baseOf(dir) {
  const d = path.resolve(dir);
  const parent = path.dirname(d);
  return path.basename(parent) === GEN_DIR ? path.dirname(parent) : d;
}
export const atlasBase = (root) => path.join(root, '.medusa-ai', 'atlas');
