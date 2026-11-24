// Shared atlas plumbing: errors/exit codes, project discovery, TypeScript loader, atomic writes, build lock.
//
// CONTRACT (extractor context `ctx`, built by build.mjs#makeContext):
//   ctx = {
//     root,                       // workspace root (abs). Index lives in <root>/.medusa-ai/atlas
//     backend,                    // backend dir (abs), contains medusa-config.(ts|js)
//     outDir,                     // abs index dir
//     ts,                         // the loaded TypeScript module (compiler API)
//     h,                          // ts.mjs helpers bound to `ts` (see atlas/ts.mjs, createHelpers)
//     rel(absPath) -> string,     // posix path relative to `root`
//     resolvePkg('@medusajs/x') -> {name, version, dir, pkg} | null   // hoisting-aware, no `exports` restrictions
//     parsed(absFile) -> Parsed,  // cached parse: {file, text, sf, line(node), consts:Map, exportsMap:Map}
//     shard(name) -> record[],    // records of an already built shard (honours DEPENDS ordering); throws if absent
//     resolveSrc(absDistFile, line, col?) -> {src, src_on_disk, gh, loc} | null   // WP-A3 hook point, never throws
//     warn(msg),                  // collected, printed by build
//     medusaVersion,              // version of @medusajs/medusa or null
//   }
// Extractor module: `export const NAME; export async function* extract(ctx)` yielding records (schema design 5.3).
// ORDER/DEPENDS/INPUTS are authoritative in extractors/index.mjs (not in the extractor modules).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXIT = { OK: 0, BUILD_ERRORS: 1, STALE: 1, MISSING: 2, ENV: 3, LOCKED: 4, NO_HITS: 5 };

export class AtlasError extends Error {
  constructor(message, code = 'E_ATLAS', exit = 1) {
    super(message);
    this.name = 'AtlasError';
    this.code = code;
    this.exit = exit;
  }
}

export const posix = (p) => p.split(path.sep).join('/');
export const sha1 = (data) => crypto.createHash('sha1').update(data).digest('hex');
export const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
export const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

export function findConfig(dir) {
  for (const n of ['medusa-config.ts', 'medusa-config.js', 'medusa-config.mjs', 'medusa-config.cjs']) {
    const p = path.join(dir, n);
    if (isFile(p)) return p;
  }
  return null;
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function subdirBackends(dir) {
  const found = [];
  for (const group of ['apps', 'packages']) {
    let names = [];
    try { names = fs.readdirSync(path.join(dir, group)).sort(); } catch { continue; }
    for (const n of names) {
      const d = path.join(dir, group, n);
      if (isDir(d) && findConfig(d)) found.push(d);
    }
  }
  return found;
}

const LOCKS = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];

function workspaceRootOf(backend) {
  // highest ancestor (inclusive) carrying a lock file or a package.json with "workspaces"; else the backend itself
  let best = null;
  for (let d = backend; ; d = path.dirname(d)) {
    const pj = readJson(path.join(d, 'package.json'));
    if (LOCKS.some((l) => isFile(path.join(d, l))) || (pj && pj.workspaces)) best = d;
    if (path.dirname(d) === d) break;
  }
  return best || backend;
}

/**
 * Locate the Medusa project from a directory (or a file inside it).
 * Returns {root, backend, outDir} or null. `root` = workspace root (index + lock file live there).
 * Order per directory while walking up: .medusa-ai/config.json {"backend"}, medusa-config.* in the dir, apps/*|packages/* children.
 */
export function findProject(start) {
  let d = path.resolve(start || process.cwd());
  try { if (isFile(d)) d = path.dirname(d); } catch { /* keep */ }
  for (; ; d = path.dirname(d)) {
    let backend = null;
    const cfg = readJson(path.join(d, '.medusa-ai', 'config.json'));
    if (cfg && typeof cfg.backend === 'string') {
      const b = path.resolve(d, cfg.backend);
      if (findConfig(b)) backend = b;
    }
    if (!backend && findConfig(d)) backend = d;
    if (!backend) backend = subdirBackends(d)[0] || null;
    if (backend) {
      const root = workspaceRootOf(backend);
      return { root, backend, outDir: path.join(root, '.medusa-ai', 'atlas') };
    }
    if (path.dirname(d) === d) return null;
  }
}

export function requireProject(start) {
  const p = findProject(start);
  if (!p) throw new AtlasError(`not a Medusa project (no medusa-config.* found from ${path.resolve(start || process.cwd())})`, 'E_NO_PROJECT', EXIT.ENV);
  return p;
}

/** Accepts a project object, or any directory/file inside one. */
export function resolveProject(rootOrDir) {
  if (rootOrDir && typeof rootOrDir === 'object' && rootOrDir.outDir) return rootOrDir;
  return findProject(rootOrDir);
}

/** Walk up node_modules directories from `from` looking for `name` (works for hoisted and scoped packages, ignores `exports`). */
export function resolvePkgDir(from, name) {
  for (let d = path.resolve(from); ; d = path.dirname(d)) {
    const dir = path.join(d, 'node_modules', ...name.split('/'));
    if (isFile(path.join(dir, 'package.json'))) return dir;
    if (path.dirname(d) === d) return null;
  }
}

export function resolvePkg(backend, name) {
  const dir = resolvePkgDir(backend, name);
  if (!dir) return null;
  const pkg = readJson(path.join(dir, 'package.json')) || {};
  return { name, version: pkg.version || null, dir, pkg };
}

const tsCache = new Map();
/** Load the `typescript` module: project (hoisting aware) -> plugin's own node_modules -> E_NO_TS (exit 3). */
export function loadTs(project) {
  const start = typeof project === 'string' ? project : project.backend;
  const key = start;
  if (tsCache.has(key)) return tsCache.get(key);
  const origins = [path.join(start, 'package.json')];
  if (project && project.root && project.root !== start) origins.push(path.join(project.root, 'package.json'));
  origins.push(import.meta.url);
  for (const o of origins) {
    try {
      const req = createRequire(o);
      const mod = req(req.resolve('typescript'));
      const ts = mod && mod.createSourceFile ? mod : mod && mod.default;
      if (ts && ts.createSourceFile) { tsCache.set(key, ts); return ts; }
    } catch { /* try next */ }
  }
  throw new AtlasError('TypeScript not found; run: npm i -D typescript', 'E_NO_TS', EXIT.ENV);
}

export function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export const LOCK_STALE_MS = 10 * 60 * 1000;

/** O_EXCL lock; stale (>10 min or dead pid) is reclaimed; contention -> AtlasError E_LOCKED (exit 4). Returns release(). */
export function acquireLock(lockFile, { staleMs = LOCK_STALE_MS } = {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, time: Date.now() }));
      fs.closeSync(fd);
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
          if (cur.pid === process.pid) fs.unlinkSync(lockFile);
        } catch { /* already gone */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let info = {};
      try { info = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { /* corrupt -> stale */ }
      const age = Date.now() - (info.time || 0);
      if (info.pid && pidAlive(info.pid) && age < staleMs) {
        throw new AtlasError(`another atlas build (pid ${info.pid}) holds ${lockFile}`, 'E_LOCKED', EXIT.LOCKED);
      }
      try { fs.unlinkSync(lockFile); } catch { /* raced */ }
    }
  }
  throw new AtlasError(`could not acquire lock ${lockFile}`, 'E_LOCKED', EXIT.LOCKED);
}
