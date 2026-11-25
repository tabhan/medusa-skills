// Scoring/matching over shards. Importable in-process (hooks) -- must stay free of the TypeScript dependency.
//
// CONTRACT (design section 9):
//   search(rootOrDir, {term, shard?, limit?}) -> {state:'ok'|'stale'|'missing', stale:[shards], total, hits:[record]}
//     hits: records (copies) plus a non-persisted `shard` field (and `_score`); never throws for a missing index (hits=[]).
//     shard: a shard name or singular alias; omitted = all built shards. limit default 20.
//   indexState(rootOrDir) -> 'ok'|'stale'|'missing'
//   indexHealth(rootOrDir) -> {state:'fresh'|'stale'|'unusable', cause?, reasons, shards} (hooks; see index.mjs)
import { resolveProject } from './common.mjs';
import { readShard, hasShard, readManifest, flatten } from './store.mjs';
import { indexState, indexHealth, staleShards } from './index.mjs';
import * as reg from './extractors/index.mjs';

export { indexState, indexHealth };

const KEY_FIELDS = ['id', 'wf_id', 'export', 'hook', 'const', 'workflow_export', 'table', 'name'];

const lower = (v) => String(v).toLowerCase();
const strip = (v) => lower(v).replace(/[-_\s]/g, '');

function flat(value, out = []) {
  if (value == null) return out;
  if (Array.isArray(value)) value.forEach((v) => flat(v, out));
  else if (typeof value === 'object') Object.values(value).forEach((v) => flat(v, out));
  else out.push(lower(value));
  return out;
}

/** Score a record for a term; 0 = no match. exact id 100 > id prefix 60 > id substring 40 > text substring 20 > token-AND fuzzy 10. */
export function score(rec, term) {
  const q = lower(term).trim();
  if (!q) return 0;
  const qs = strip(q);
  const keys = [];
  for (const f of KEY_FIELDS) if (typeof rec[f] === 'string' && rec[f]) keys.push(lower(rec[f]));
  let best = 0;
  for (const k of keys) {
    if (k === q) best = Math.max(best, 100);
    else if (k.startsWith(q)) best = Math.max(best, 60);
    else if (k.includes(q)) best = Math.max(best, 40);
    else {
      const ks = strip(k);
      if (ks === qs) best = Math.max(best, 90);
      else if (ks.startsWith(qs)) best = Math.max(best, 55);
      else if (ks.includes(qs)) best = Math.max(best, 35);
    }
  }
  if (best) return best;
  if (rec.text && (lower(rec.text).includes(q) || strip(rec.text).includes(qs))) return 20;
  const tokens = q.split(/\s+/).filter(Boolean).map(strip);
  const hay = strip(flat(rec).join('\n'));
  return tokens.every((t) => hay.includes(t)) ? 10 : 0;
}

const isProject = (r) => r.origin === 'project';

function rank(scored, limit) {
  scored.sort((a, b) => b.s - a.s || (isProject(b.r) ? 1 : 0) - (isProject(a.r) ? 1 : 0) || String(a.r.id).length - String(b.r.id).length || (String(a.r.id) < String(b.r.id) ? -1 : 1));
  return scored.slice(0, limit);
}

export function resolveShardName(s) {
  return reg.ALIASES[s] || (reg.NAME.includes(s) ? s : null);
}

/** Search one shard from disk. Returns scored [{r, s}] (unsorted, unbounded). Throws MissingShard if the shard file is absent. */
export function searchShard(outDir, shard, term) {
  const tokens = String(term).trim().split(/\s+/).filter(Boolean);
  const out = [];
  for (const r of readShard(outDir, shard, tokens)) {
    const s = score(r, term);
    if (s) out.push({ r, s, shard });
  }
  return out;
}

export function search(rootOrDir, { term, shard, limit = 20 } = {}) {
  const project = resolveProject(rootOrDir);
  const state = indexState(project || rootOrDir);
  if (!project || state === 'missing') return { state: 'missing', stale: [], total: 0, hits: [] };
  const stale = state === 'stale' ? staleShards(project) : [];
  let shards;
  if (shard) {
    const n = resolveShardName(shard);
    if (!n) return { state, stale, total: 0, hits: [] };
    shards = [n];
  } else shards = reg.NAME.filter((n) => !reg.SEARCH_EXCLUDED.has(n));
  const scored = [];
  for (const n of shards) {
    if (!hasShard(project.outDir, n)) continue;
    scored.push(...searchShard(project.outDir, n, term));
  }
  const top = rank(scored, Math.max(1, limit));
  return { state, stale, total: scored.length, hits: top.map(({ r, s, shard: sh }) => ({ ...r, shard: sh, _score: s })) };
}

/** Find one record by exact id (case-insensitive fallback). */
export function show(rootOrDir, shard, id) {
  const project = resolveProject(rootOrDir);
  const n = resolveShardName(shard);
  if (!project || !n || !hasShard(project.outDir, n)) return null;
  let ci = null;
  for (const r of readShard(project.outDir, n, [id])) {
    if (r.id === id) return { ...r, shard: n };
    if (!ci && lower(r.id) === lower(id)) ci = r;
  }
  return ci ? { ...ci, shard: n } : null;
}

export { readManifest, flatten };
