// Shared test helpers for WP-A1 tests (not a test file).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { findProject } from '../../atlas/common.mjs';
import * as store from '../../atlas/store.mjs';
import * as reg from '../../atlas/extractors/index.mjs';
import { currentStamps, inputsHash } from '../../atlas/index.mjs';

export function tmpdir(prefix = 'atlas-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function write(file, content = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Workspace layout: <tmp>/package-lock.json, <tmp>/apps/backend/{medusa-config.ts,src/...}. */
export function makeProject() {
  const root = tmpdir();
  write(path.join(root, 'package.json'), JSON.stringify({ name: 'ws', workspaces: ['apps/*'] }));
  write(path.join(root, 'package-lock.json'), '{"lock":1}');
  const backend = path.join(root, 'apps', 'backend');
  write(path.join(backend, 'package.json'), '{"name":"backend"}');
  write(path.join(backend, 'medusa-config.ts'), 'export default {}');
  for (const f of ['workflows/a.ts', 'subscribers/s.ts', 'api/store/x/route.ts', 'jobs/j.ts', 'admin/widgets/w.tsx', 'links/l.ts', 'modules/blog/models/post.ts']) write(path.join(backend, 'src', f), '// x');
  return { root, backend, project: findProject(backend) };
}

/** Write a shard + manifest entry stamped with the project's current inputs. */
export async function stampShards(project, records = {}, names = reg.available()) {
  const man = store.readManifest(project.outDir) || { schema: store.SCHEMA, shards: {} };
  const stamps = currentStamps(project, names);
  for (const n of names) {
    const count = await store.writeShard(project.outDir, n, records[n] || []);
    const now = Date.now();
    man.shards[n] = { count, inputs: stamps[n], inputs_hash: inputsHash(stamps[n]), built_at: new Date(now).toISOString(), built_ms: now, ms: 1 };
  }
  man.built_at = new Date().toISOString();
  store.writeManifest(project.outDir, man);
}

export function captureIo(cwd) {
  const out = [], err = [];
  return { cwd, stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) }, out: () => out.join(''), err: () => err.join('') };
}

/** typescript from the plugin, or from hites as a stand-in; null when neither is installed. */
export function tryTs() {
  for (const from of [import.meta.url, 'file:///opt/projects/hites/package.json']) {
    try { const r = createRequire(from); return r(r.resolve('typescript')); } catch { /* next */ }
  }
  return null;
}
