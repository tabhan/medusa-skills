// Build orchestration: select shards, run extractors in ORDER/DEPENDS order, stamp inputs, write manifest.json.
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AtlasError, EXIT, acquireLock, atomicWrite, baseOf, resolveGeneration, GEN_DIR, CURRENT, loadTs, resolvePkg, posix, PLUGIN_ROOT } from './common.mjs';
import { createHelpers } from './ts.mjs';
import { writeShard, readShardAll, readManifest, writeManifest, SCHEMA_VERSION, MissingShard, hasShard, recordFailure, clearFailure, FAIL_FILE, KICK_FILE, MANIFEST } from './store.mjs';
import { currentStamps, inputsHash, shardStatus } from './index.mjs';
import * as reg from './extractors/index.mjs';

async function loadResolveSrc(project) {
  // WP-A3 hook point: atlas/srcmap.mjs `resolveSrc(absDistFile, line, col?, {cacheDir, root})` -> {src, src_on_disk, gh, loc} | null.
  const f = path.join(PLUGIN_ROOT, 'atlas', 'srcmap.mjs');
  if (!fs.existsSync(f)) return () => null;
  try {
    const mod = await import(pathToFileURL(f).href);
    const fn = mod.resolveSrc || mod.default?.resolveSrc;
    if (typeof fn !== 'function') return () => null;
    const opts = { cacheDir: path.join(project.outDir, 'cache', 'srcmap'), root: project.root };
    return (file, line, col) => {
      try { return fn(file, line, col, opts) ?? null; } catch { return null; }
    };
  } catch { return () => null; }
}

/** Build the extractor context (shape documented in common.mjs). */
export async function makeContext(project, { ts, warn, noTs } = {}) {
  if (!ts && !noTs) ts = loadTs(project);
  const h = ts ? createHelpers(ts) : null;
  const warnings = [];
  const shardCache = new Map();
  const medusa = resolvePkg(project.backend, '@medusajs/medusa');
  const ctx = {
    root: project.root,
    backend: project.backend,
    outDir: project.outDir,
    ts,
    h,
    medusaVersion: medusa?.version ?? null,
    warnings,
    rel: (abs) => posix(path.relative(project.root, abs)),
    resolvePkg: (name) => resolvePkg(project.backend, name),
    parsed: (file) => h.parsed(file),
    shard: (name) => {
      if (!shardCache.has(name)) {
        if (!hasShard(project.outDir, name)) throw new MissingShard(name);
        shardCache.set(name, readShardAll(project.outDir, name));
      }
      return shardCache.get(name);
    },
    resolveSrc: await loadResolveSrc(project),
    warn: (msg) => { warnings.push(msg); if (warn) warn(msg); },
  };
  ctx.invalidateShard = (name) => shardCache.delete(name);
  return ctx;
}

/**
 * Build shards. Default: stale/missing shards (+ dependents). opts: {all, shards:[names], out:{write}, available?:[names], loader?:async name=>module, ts?:module (test seams)}
 * Writes into project.outDir in place (the current generation, or the flat index). opts.lockHeld: the caller (buildStaged) holds the lock.
 * Returns {built:{name:count}, errors:{name:message}, targets:[...], ms}. Throws AtlasError for env/lock problems (before any write).
 */
export async function build(project, opts = {}) {
  const out = opts.out || { write() {} };
  const t0 = Date.now();
  const avail = opts.available || reg.available();
  const loader = opts.loader || reg.load;
  let targets;
  if (opts.shards?.length) {
    const unavailable = opts.shards.filter((s) => !avail.includes(s));
    if (unavailable.length) throw new AtlasError(`extractor not available: ${unavailable.join(',')}`, 'E_USAGE', EXIT.ENV);
    targets = reg.withDependents(opts.shards, avail).filter((n) => avail.includes(n));
  } else if (opts.all) targets = avail;
  else {
    const st = shardStatus(project, avail);
    targets = reg.withDependents(Object.keys(st).filter((n) => st[n].state !== 'fresh'), avail).filter((n) => avail.includes(n));
  }
  targets = reg.ordered(targets);
  if (!targets.length) return { built: {}, errors: {}, targets, ms: Date.now() - t0 };

  const noTs = targets.every((n) => reg.NO_TS.has(n));
  const ts = opts.ts || (noTs ? null : loadTs(project)); // E_NO_TS before taking the lock
  const release = opts.lockHeld ? () => {} : acquireLock(path.join(baseOf(project.outDir), '.lock'));
  const built = {};
  const errors = {};
  try {
    const ctx = await makeContext(project, { ts, noTs, warn: (m) => out.write(`! ${m}\n`) });
    const pre = currentStamps(project, targets); // snapshot before extraction: an edit mid-build stays stale
    const manifest = readManifest(project.outDir) || { schema: SCHEMA_VERSION, shards: {} };
    manifest.medusa_version = ctx.medusaVersion;
    for (const name of targets) {
      const failedDep = reg.dependsOf(name).find((d) => errors[d]);
      const s0 = Date.now();
      try {
        if (failedDep) throw new AtlasError(`dependency '${failedDep}' failed`, 'E_DEP');
        const mod = await loader(name);
        const count = await writeShard(project.outDir, name, mod.extract(ctx));
        ctx.invalidateShard(name);
        const now = Date.now();
        manifest.shards[name] = { count, inputs_hash: inputsHash(pre[name]), inputs: pre[name], built_at: new Date(now).toISOString(), built_ms: now, ms: now - s0 };
        built[name] = count;
        out.write(`${name.padEnd(12)} ${String(count).padStart(6)} records  ${((now - s0) / 1000).toFixed(1)}s\n`);
      } catch (e) {
        errors[name] = e.message || String(e);
        const prev = manifest.shards[name];
        manifest.shards[name] = { ...(prev || {}), count: prev?.count ?? 0, error: errors[name], inputs: null, built_at: new Date().toISOString(), built_ms: prev?.built_ms ?? 0 };
        out.write(`${name.padEnd(12)} FAILED: ${errors[name]}\n`);
      }
      manifest.built_at = new Date().toISOString();
      writeManifest(project.outDir, manifest); // manifest last, after every shard file
    }
  } finally {
    release();
  }
  return { built, errors, targets, ms: Date.now() - t0 };
}

/**
 * Rebuild the notes shard when a note file changed since it was built (or it was never built while the rest of the index
 * exists). Notes need no TypeScript and are cheap; used by `medusa-atlas notes` and SessionStart so a note written or
 * edited by hand is visible at once. Never throws. Returns true when the shard was rebuilt.
 */
export async function refreshNotes(project) {
  try {
    if (!readManifest(project.outDir) || !fs.existsSync(path.join(project.root, '.medusa-ai', 'notes'))) return false;
    const st = shardStatus(project, ['notes']).notes;
    if (st.state === 'fresh' || !(st.reasons.includes('notes') || st.reasons.includes('not built'))) return false;
    const res = await build(project, { shards: ['notes'] });
    return !res.errors.notes;
  } catch { return false; }
}

const STAGING = '.staging-';
const COPY_SKIP = new Set(['.lock', FAIL_FILE, KICK_FILE, GEN_DIR, CURRENT]);

/**
 * Publish `staging` as generation `<base>/gen/<id>`, then flip the `<base>/current` pointer file (temp + rename, atomic).
 * The previous generation stays for in-flight readers; older ones go. A pre-generation flat index is removed one flip
 * later, for the same reason. Returns the new generation dir.
 */
export function publishGeneration(base, staging) {
  const gens = path.join(base, GEN_DIR);
  fs.mkdirSync(gens, { recursive: true });
  const id = `${String(Date.now()).padStart(15, '0')}-${process.pid}`;
  const cur = resolveGeneration(base);
  const prev = cur === base ? null : path.basename(cur);
  fs.renameSync(staging, path.join(gens, id));
  atomicWrite(path.join(base, CURRENT), `${GEN_DIR}/${id}\n`);
  for (const old of fs.readdirSync(gens)) if (old !== id && old !== prev) fs.rmSync(path.join(gens, old), { recursive: true, force: true });
  if (prev) {
    for (const e of fs.readdirSync(base)) if (e.endsWith('.jsonl') || e === MANIFEST || e === 'cache') fs.rmSync(path.join(base, e), { recursive: true, force: true });
  }
  return path.join(gens, id);
}

/**
 * Incremental rebuild that never touches the live index until it fully succeeds: copy the live generation (or the flat
 * index) to a staging dir, rebuild stale/missing shards there, publish a new generation. Any failure removes the staging
 * dir, keeps the live index and records `.rebuild-failed.json`; success clears it.
 * Returns 'built' | 'fresh' | 'running' (another build holds the lock) | 'failed'. Never throws. opts as build().
 */
export async function buildStaged(project, opts = {}) {
  const base = baseOf(project.outDir);
  let release;
  try { release = acquireLock(path.join(base, '.lock')); } catch { return 'running'; }
  const staging = path.join(base, GEN_DIR, `${STAGING}${process.pid}`);
  try {
    const live = resolveGeneration(base);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    for (const e of fs.readdirSync(live)) { // entry by entry: the live dir may be the base that contains the staging dir
      if (!COPY_SKIP.has(e) && !e.includes('.tmp.')) fs.cpSync(path.join(live, e), path.join(staging, e), { recursive: true, filter: (src) => !path.basename(src).includes('.tmp.') });
    }
    const res = await build({ ...project, outDir: staging }, { ...opts, lockHeld: true });
    const failed = Object.keys(res.errors);
    if (failed.length) throw new Error(`shard(s) failed: ${failed.map((n) => `${n}: ${res.errors[n]}`).join('; ')}`);
    if (!Object.keys(res.built).length) { clearFailure(base); return 'fresh'; }
    publishGeneration(base, staging);
    clearFailure(base);
    return 'built';
  } catch (e) {
    recordFailure(base, `${e?.name || 'Error'}: ${e?.message || e}`);
    return 'failed';
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    release();
  }
}
