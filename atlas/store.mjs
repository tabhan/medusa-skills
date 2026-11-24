// JSONL shard storage + manifest.json. Every write is atomic (tmp -> fsync -> rename); the manifest is written last.
import fs from 'node:fs';
import path from 'node:path';
import { AtlasError, EXIT, atomicWrite } from './common.mjs';

export const MANIFEST = 'manifest.json';
export const SCHEMA = 1;
export const shardPath = (outDir, name) => path.join(outDir, `${name}.jsonl`);

export class MissingShard extends AtlasError {
  constructor(name) { super(`shard '${name}' not built; run: medusa-atlas build --shard ${name}`, 'E_MISSING', EXIT.MISSING); }
}

/** Consume a sync/async iterable of records into <name>.jsonl; a throwing iterable leaves the previous shard intact. Returns the count. */
export async function writeShard(outDir, name, records) {
  fs.mkdirSync(outDir, { recursive: true });
  const file = shardPath(outDir, name);
  const tmp = `${file}.tmp.${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  let count = 0;
  try {
    const chunk = [];
    for await (const rec of records) {
      chunk.push(JSON.stringify(rec));
      count++;
      if (chunk.length >= 500) { fs.writeSync(fd, chunk.join('\n') + '\n'); chunk.length = 0; }
    }
    if (chunk.length) fs.writeSync(fd, chunk.join('\n') + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* closed */ }
    try { fs.unlinkSync(tmp); } catch { /* gone */ }
    throw e;
  }
  return count;
}

/** Strip JSON escapes and separators so raw-line prefiltering matches the way search normalises. */
export const flatten = (s) => s.toLowerCase().replace(/\\/g, '').replace(/[-_\s]/g, '');

/**
 * Yield records. `terms` (plain query tokens) cheaply skip lines before JSON.parse: a line must contain every token
 * (case-folded, ignoring - _ and whitespace). Necessary condition only; callers still score.
 */
export function* readShard(outDir, name, terms) {
  const file = shardPath(outDir, name);
  let data;
  try { data = fs.readFileSync(file, 'utf8'); } catch { throw new MissingShard(name); }
  const needles = (terms || []).map(flatten).filter(Boolean);
  for (const line of data.split('\n')) {
    if (!line) continue;
    if (needles.length) {
      const f = flatten(line);
      if (!needles.every((n) => f.includes(n))) continue;
    }
    yield JSON.parse(line);
  }
}

export const readShardAll = (outDir, name) => [...readShard(outDir, name)];
export const hasShard = (outDir, name) => fs.existsSync(shardPath(outDir, name));

export function listShards(outDir) {
  try { return fs.readdirSync(outDir).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)).sort(); } catch { return []; }
}

export function readManifest(outDir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(outDir, MANIFEST), 'utf8'));
    return m && m.schema === SCHEMA && m.shards ? m : null;
  } catch { return null; }
}

export function writeManifest(outDir, manifest) {
  atomicWrite(path.join(outDir, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
}
