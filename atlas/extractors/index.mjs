// Extractor registry. AUTHORITATIVE source for shard ORDER / DEPENDS / INPUTS (extractor modules only export NAME + extract).
//
// Extractor module contract: atlas/extractors/<shard>.mjs
//   export const NAME = '<shard>'                 // must equal the registry name
//   export async function* extract(ctx)            // yield records (design 5.3); ctx shape documented in atlas/common.mjs
// A shard whose module file does not exist yet is simply not "available" (skipped by build/status).
//
// INPUTS: what can make a shard stale (see index.mjs):
//   lock:true            sha1 of package-lock.json | pnpm-lock.yaml | yarn.lock at the workspace root
//   src:[{dir, ext?, includes?}]   files under <backend>/<dir> (mtime+size fingerprint); ext = suffix list, includes = path substring
//   config:true          medusa-config.* mtime+size
//   notes:true           fingerprint of <root>/.medusa-ai/notes/*.md
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AtlasError } from '../common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TS = ['.ts', '.tsx', '.js', '.mjs'];
const wf = { lock: true, src: [{ dir: 'src/workflows', ext: TS }] };

export const INPUTS = {
  workflows: wf,
  steps: wf,
  hooks: wf,
  events: { lock: true, src: [{ dir: 'src/workflows', ext: TS }, { dir: 'src/subscribers', ext: TS }] },
  modules: { lock: true, config: true, src: [{ dir: 'src/modules', ext: TS }] },
  services: { lock: true, src: [{ dir: 'src/modules', ext: TS }] },
  models: { lock: true, src: [{ dir: 'src/modules', ext: TS, includes: '/models/' }] },
  links: { lock: true, src: [{ dir: 'src/links', ext: TS }] },
  routes: { lock: true, src: [{ dir: 'src/api', ext: TS }] },
  middlewares: { lock: true, src: [{ dir: 'src/api', ext: TS }] },
  subscribers: { lock: true, src: [{ dir: 'src/subscribers', ext: TS }] },
  jobs: { lock: false, src: [{ dir: 'src/jobs', ext: TS }] },
  zones: { lock: true, src: [{ dir: 'src/admin', ext: ['.ts', '.tsx'] }] },
  unsafe: { lock: true, src: [{ dir: 'src/api', ext: TS }, { dir: 'src/workflows', ext: TS }, { dir: 'src/links', ext: TS }] },
  notes: { lock: false, notes: true }, // <root>/.medusa-ai/notes/*.md
};

export const ORDER = {
  workflows: 10, steps: 10, hooks: 10, modules: 10, routes: 10, middlewares: 10, jobs: 10, zones: 10,
  events: 20,
  services: 30, models: 30, links: 30,
  subscribers: 40,
  unsafe: 90,
  notes: 200,
};

export const DEPENDS = {
  events: ['workflows'],
  services: ['modules'],
  models: ['modules'],
  links: ['modules'],
  subscribers: ['events'],
  unsafe: ['workflows', 'routes'],
  notes: ['workflows', 'steps', 'hooks', 'modules', 'services', 'models', 'links', 'routes', 'middlewares', 'events', 'subscribers', 'jobs', 'zones'],
};

/** Shards whose extractor never touches the TypeScript compiler (a build of only these does not need it). */
export const NO_TS = new Set(['notes']);
/** Shards `search` skips: they have their own command. */
export const SEARCH_EXCLUDED = new Set(['notes']);

export const NAME = Object.keys(INPUTS);
export const FILES = Object.fromEntries(NAME.map((n) => [n, path.join(HERE, `${n}.mjs`)]));

/** Singular CLI aliases -> shard name. */
export const ALIASES = Object.fromEntries([...NAME.filter((n) => n !== 'unsafe' && n !== 'notes').map((n) => [n.replace(/s$/, ''), n]), ['unsafe', 'unsafe']]);

export const isAvailable = (name) => fs.existsSync(FILES[name]);
export const available = () => NAME.filter(isAvailable);
export const dependsOf = (name) => DEPENDS[name] || [];

/** Close `names` over reverse DEPENDS (a rebuilt shard never leaves a stale consumer). Result restricted to `universe`. */
export function withDependents(names, universe = NAME) {
  const out = new Set(names);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of universe) if (!out.has(n) && dependsOf(n).some((d) => out.has(d))) { out.add(n); grew = true; }
  }
  return [...out];
}

/** Topological order, ORDER then name as tie-break. */
export function ordered(names) {
  const set = new Set(names);
  const done = [];
  const seen = new Set();
  const key = (a, b) => (ORDER[a] ?? 100) - (ORDER[b] ?? 100) || (a < b ? -1 : 1);
  const visit = (n) => {
    if (seen.has(n)) return;
    seen.add(n);
    for (const d of [...dependsOf(n)].sort(key)) if (set.has(d)) visit(d);
    done.push(n);
  };
  for (const n of [...set].sort(key)) visit(n);
  return done;
}

export function parseShardList(csv) {
  const out = [];
  for (const raw of String(csv || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const n = ALIASES[raw] || (NAME.includes(raw) ? raw : null);
    if (!n) throw new AtlasError(`unknown shard: ${raw} (known: ${NAME.join(',')})`, 'E_USAGE', 2);
    out.push(n);
  }
  return out;
}

export async function load(name) {
  if (!isAvailable(name)) throw new AtlasError(`extractor ${name} not implemented (${FILES[name]})`, 'E_NO_EXTRACTOR');
  const mod = await import(pathToFileURL(FILES[name]).href);
  if (mod.NAME !== name || typeof mod.extract !== 'function') throw new AtlasError(`extractor ${name}.mjs must export NAME='${name}' and extract(ctx)`, 'E_EXTRACTOR');
  return mod;
}
