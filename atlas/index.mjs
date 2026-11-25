// Staleness: per-shard input fingerprints (lock / src / config / notes / extractor code) compared against manifest.json.
// Cheap enough to run per query (one stat per src file, one lock-file hash). Rebuilds happen in build.mjs (buildStaged), never here.
import fs from 'node:fs';
import path from 'node:path';
import { sha1, findConfig, posix, resolveProject, PLUGIN_ROOT } from './common.mjs';
import { readManifest, inspectManifest, hasShard } from './store.mjs';
import { fingerprint as notesFingerprint } from './notes.mjs';
import * as reg from './extractors/index.mjs';

const LOCK_FILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
export const LABELS = { lock: 'lockfile', src: 'src', config: 'medusa-config', notes: 'notes', extractor: 'extractor code' };

export function lockHash(root) {
  for (const n of LOCK_FILES) {
    try { return sha1(fs.readFileSync(path.join(root, n))); } catch { /* next */ }
  }
  return 'none';
}

function walkStat(dir, rel, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) { if (e.name !== 'node_modules') walkStat(p, r, out); continue; }
    try { const st = fs.statSync(p); out.push([r, Math.floor(st.mtimeMs), st.size]); } catch { /* vanished */ }
  }
}

/** (relpath, mtimeMs, size) of every file under <backend>/<dir>; memoised per `memo` Map within one computation. */
function listDir(backend, dir, memo) {
  if (!memo.has(dir)) { const out = []; walkStat(path.join(backend, dir), dir, out); out.sort((a, b) => (a[0] < b[0] ? -1 : 1)); memo.set(dir, out); }
  return memo.get(dir);
}

function srcStamp(backend, specs, memo) {
  const h = [];
  for (const s of specs) {
    for (const [r, m, z] of listDir(backend, s.dir, memo)) {
      if (s.ext && !s.ext.some((x) => r.endsWith(x))) continue;
      if (s.includes && !r.includes(s.includes)) continue;
      h.push(`${r}\0${m}\0${z}`);
    }
  }
  return sha1(h.join('\n'));
}

function configStamp(backend) {
  const c = findConfig(backend);
  if (!c) return 'none';
  const st = fs.statSync(c);
  return `${path.basename(c)}:${Math.floor(st.mtimeMs)}:${st.size}`;
}

const extCache = new Map();
/** Hash of the code that shapes a shard's records: its extractor (+ .json sibling), ts.mjs and srcmap.mjs. */
export function extractorHash(name) {
  if (extCache.has(name)) return extCache.get(name);
  const extra = name === 'notes' ? ['notes.mjs', 'semver.mjs'] : ['ts.mjs', 'srcmap.mjs'];
  const files = [reg.FILES[name], reg.FILES[name].replace(/\.mjs$/, '.json'), ...extra.map((f) => path.join(PLUGIN_ROOT, 'atlas', f))];
  const h = files.map((f) => { try { return sha1(fs.readFileSync(f)); } catch { return '-'; } });
  const out = sha1(h.join(':'));
  extCache.set(name, out);
  return out;
}
export const resetExtractorCache = () => extCache.clear();

/** {shard: {lock, src, config, extractor}} (null = input not used by the shard) for the project as it is now. */
export function currentStamps(project, names) {
  const memo = new Map();
  let lock, notesFp;
  const cfg = configStamp(project.backend);
  const out = {};
  for (const n of names) {
    const spec = reg.INPUTS[n] || { lock: true, src: [] };
    out[n] = {
      lock: spec.lock ? (lock ??= lockHash(project.root)) : null,
      src: spec.src?.length ? srcStamp(project.backend, spec.src, memo) : null,
      config: spec.config ? cfg : null,
      notes: spec.notes ? (notesFp ??= notesFingerprint(project.root) ?? 'none') : null,
      extractor: extractorHash(n),
    };
  }
  return out;
}

export const inputsHash = (stamps) => sha1(JSON.stringify(stamps));

/** {shard: {state:'fresh'|'stale'|'missing', reasons:[...]}} over available() shards (or `names`). */
export function shardStatus(project, names) {
  const man = readManifest(project.outDir);
  const wanted = names || reg.available();
  const now = currentStamps(project, wanted);
  const res = {};
  for (const n of wanted) {
    const meta = man?.shards?.[n];
    if (!meta || !hasShard(project.outDir, n)) { res[n] = { state: 'missing', reasons: ['not built'] }; continue; }
    if (meta.error || !meta.inputs) { res[n] = { state: 'stale', reasons: ['last build failed'] }; continue; }
    const reasons = Object.keys(LABELS).filter((k) => (meta.inputs[k] ?? null) !== (now[n][k] ?? null)).map((k) => LABELS[k]);
    res[n] = { state: reasons.length ? 'stale' : 'fresh', reasons };
  }
  // A shard built from another shard is stale when that shard is stale/missing or was rebuilt after it.
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of wanted) {
      if (res[n].state !== 'fresh') continue;
      for (const d of reg.dependsOf(n)) {
        const dm = man?.shards?.[d], m = man?.shards?.[n];
        const dState = res[d]?.state ?? (dm ? 'fresh' : 'missing');
        if (dState !== 'fresh' || (dm?.built_ms ?? 0) > (m?.built_ms ?? 0)) { res[n] = { state: 'stale', reasons: [`shard ${d}`] }; changed = true; break; }
      }
    }
  }
  return res;
}

/**
 * Index health, the hooks' state machine. Never throws.
 *   fresh   every shard matches its inputs.
 *   stale   usable: src, config, notes or extractor fingerprint changed (or a shard is unbuilt or failed); answers come from the old index.
 *   unusable  manifest missing or corrupt (cause missing|corrupt), schema version mismatch (schema), or the lockfile fingerprint changed (lockfile).
 * -> {state:'fresh'|'stale'|'unusable', cause?:'missing'|'corrupt'|'schema'|'lockfile', reasons:[labels], shards:[stale names]}
 */
export function indexHealth(root) {
  try {
    const project = resolveProject(root);
    if (!project) return { state: 'unusable', cause: 'missing', reasons: ['not a Medusa project'], shards: [] };
    const { status } = inspectManifest(project.outDir);
    if (status !== 'ok') return { state: 'unusable', cause: status, reasons: [status === 'schema' ? 'index format' : status === 'corrupt' ? 'unreadable manifest' : 'no index'], shards: [] };
    const st = shardStatus(project);
    const stale = Object.entries(st).filter(([, v]) => v.state !== 'fresh');
    if (!Object.keys(st).length) return { state: 'unusable', cause: 'missing', reasons: ['no shards'], shards: [] };
    if (!stale.length) return { state: 'fresh', reasons: [], shards: [] };
    const reasons = [...new Set(stale.flatMap(([, v]) => v.reasons))];
    const shards = stale.map(([k]) => k);
    return reasons.includes(LABELS.lock) ? { state: 'unusable', cause: 'lockfile', reasons, shards } : { state: 'stale', reasons, shards };
  } catch { return { state: 'unusable', cause: 'corrupt', reasons: ['unreadable index'], shards: [] }; }
}

/** 'ok' | 'stale' | 'missing' (legacy view of indexHealth: a lockfile change is stale, other unusable causes are missing). */
export function indexState(root) {
  const h = indexHealth(root);
  if (h.state === 'fresh') return 'ok';
  return h.state === 'stale' || h.cause === 'lockfile' ? 'stale' : 'missing';
}

/** Names of shards that are stale or missing (for the stderr hint); [] when everything is fresh. */
export function staleShards(root) {
  const project = resolveProject(root);
  if (!project) return [];
  return Object.entries(shardStatus(project)).filter(([, v]) => v.state !== 'fresh').map(([k]) => k);
}

export { posix };
