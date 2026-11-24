import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findProject, resolvePkg, AtlasError } from '../../atlas/common.mjs';
import * as reg from '../../atlas/extractors/index.mjs';
import * as store from '../../atlas/store.mjs';
import { shardStatus, indexState, currentStamps, staleShards } from '../../atlas/index.mjs';
import { build } from '../../atlas/build.mjs';
import { makeProject, stampShards, write, tmpdir, tryTs } from './_atlas-helpers.mjs';

const ALL = reg.NAME; // shardStatus(project, names) works for shards whose extractor file does not exist yet
const bump = (f) => { const t = new Date(Date.now() + 5000); fs.utimesSync(f, t, t); };

test('findProject: from backend, workspace root, a sibling app, a file; config override; non-project', () => {
  const { root, backend } = makeProject();
  write(path.join(root, 'apps', 'storefront', 'package.json'), '{}');
  for (const start of [backend, root, path.join(root, 'apps', 'storefront'), path.join(backend, 'src', 'workflows', 'a.ts')]) {
    const p = findProject(start);
    assert.equal(p.root, root);
    assert.equal(p.backend, backend);
    assert.equal(p.outDir, path.join(root, '.medusa-ai', 'atlas'));
  }
  write(path.join(root, 'packages', 'alt', 'medusa-config.js'), '');
  write(path.join(root, '.medusa-ai', 'config.json'), '{"backend":"packages/alt"}');
  assert.equal(findProject(root).backend, path.join(root, 'packages', 'alt'));
  assert.equal(findProject(tmpdir()), null);
});

test('single-package project: root == backend', () => {
  const d = tmpdir();
  write(path.join(d, 'medusa-config.ts'), '');
  write(path.join(d, 'yarn.lock'), '');
  const p = findProject(d);
  assert.equal(p.root, d); assert.equal(p.backend, d);
});

test('resolvePkg finds hoisted packages (ignores exports) and returns version', () => {
  const { root, backend } = makeProject();
  write(path.join(root, 'node_modules', '@medusajs', 'core-flows', 'package.json'), '{"name":"@medusajs/core-flows","version":"2.23.0"}');
  const r = resolvePkg(backend, '@medusajs/core-flows');
  assert.equal(r.version, '2.23.0');
  assert.equal(r.dir, path.join(root, 'node_modules', '@medusajs', 'core-flows'));
  assert.equal(resolvePkg(backend, '@medusajs/nope'), null);
});

test('registry: ordered() respects DEPENDS, withDependents closes over reverse deps, aliases', () => {
  const o = reg.ordered(ALL);
  for (const n of ALL) for (const d of reg.dependsOf(n)) assert.ok(o.indexOf(d) < o.indexOf(n), `${d} before ${n}`);
  assert.deepEqual(reg.ordered(['subscribers', 'workflows', 'events']), ['workflows', 'events', 'subscribers']);
  assert.deepEqual(reg.withDependents(['workflows']).sort(), ['events', 'notes', 'subscribers', 'unsafe', 'workflows']);
  assert.deepEqual(reg.withDependents(['modules']).sort(), ['links', 'models', 'modules', 'notes', 'services']);
  assert.deepEqual(reg.withDependents(['notes']), ['notes'], 'nothing depends on notes');
  assert.equal(reg.ALIASES.note, undefined, 'notes have their own command');
  assert.deepEqual(reg.parseShardList('hook,route,unsafe'), ['hooks', 'routes', 'unsafe']);
  assert.throws(() => reg.parseShardList('bogus'), /unknown shard/);
  assert.equal(reg.ALIASES.middleware, 'middlewares');
  assert.equal(reg.ALIASES.zone, 'zones');
});

test('status: missing -> fresh -> only touched shards go stale', async () => {
  const { project, backend } = makeProject();
  assert.equal(indexState(project), 'missing');
  assert.ok(Object.values(shardStatus(project, ALL)).every((v) => v.state === 'missing'));
  await stampShards(project, {}, ALL);
  const fresh = shardStatus(project, ALL);
  assert.ok(Object.values(fresh).every((v) => v.state === 'fresh'), JSON.stringify(fresh));

  // touch src/api/** -> routes, middlewares (+ unsafe via its src dirs) stale; workflows etc. fresh
  bump(path.join(backend, 'src/api/store/x/route.ts'));
  let st = shardStatus(project, ALL);
  const stale = Object.keys(st).filter((k) => st[k].state === 'stale').sort();
  assert.deepEqual(stale, ['middlewares', 'notes', 'routes', 'unsafe']);
  assert.deepEqual(st.routes.reasons, ['src']);
  assert.equal(st.workflows.state, 'fresh');
  assert.equal(st.jobs.state, 'fresh');
});

test('status: new file under src/workflows stales workflows/steps/hooks/events (+dependents), not routes', async () => {
  const { project, backend } = makeProject();
  await stampShards(project, {}, ALL);
  write(path.join(backend, 'src/workflows/new.ts'), '// new');
  const st = shardStatus(project, ALL);
  const stale = Object.keys(st).filter((k) => st[k].state === 'stale').sort();
  assert.deepEqual(stale, ['events', 'hooks', 'notes', 'steps', 'subscribers', 'unsafe', 'workflows']);
  assert.equal(st.subscribers.reasons[0], 'shard events', 'propagated through DEPENDS');
  assert.equal(st.routes.state, 'fresh');
});

test('status: models only react to src/modules/*/models, config to modules, jobs ignore the lock', async () => {
  const { project, backend, root } = makeProject();
  await stampShards(project, {}, ALL);
  write(path.join(backend, 'src/modules/blog/service.ts'), '// svc');
  let st = shardStatus(project, ALL);
  assert.deepEqual(st.models.reasons, ['shard modules'], 'models do not read src/modules/*/service.ts themselves');
  assert.deepEqual(st.services.reasons, ['src']);
  assert.equal(st.modules.state, 'stale');
  await stampShards(project, {}, ALL);
  bump(path.join(backend, 'medusa-config.ts'));
  st = shardStatus(project, ALL);
  assert.deepEqual(Object.keys(st).filter((k) => st[k].state === 'stale').sort(), ['links', 'models', 'modules', 'notes', 'services']);
  assert.deepEqual(st.modules.reasons, ['medusa-config']);
  await stampShards(project, {}, ALL);
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lock":2}');
  st = shardStatus(project, ALL);
  assert.equal(st.jobs.state, 'fresh');
  assert.equal(st.zones.state, 'stale');
  assert.equal(st.notes.state, 'stale', 'notes follow every shard they resolve anchors against');
  assert.deepEqual(st.zones.reasons, ['lockfile']);
  assert.equal(Object.values(st).filter((v) => v.state === 'stale').length, ALL.length - 1);
});

test('status: a failed shard is stale; dependent built earlier than its dependency is stale', async () => {
  const { project } = makeProject();
  await stampShards(project, {}, ALL);
  const man = store.readManifest(project.outDir);
  man.shards.routes = { ...man.shards.routes, error: 'boom', inputs: null };
  man.shards.events.built_ms = man.shards.workflows.built_ms - 1;
  store.writeManifest(project.outDir, man);
  const st = shardStatus(project, ALL);
  assert.deepEqual(st.routes, { state: 'stale', reasons: ['last build failed'] });
  assert.deepEqual(st.events, { state: 'stale', reasons: ['shard workflows'] });
});

test('indexState / staleShards over available shards', async () => {
  const { project, backend } = makeProject();
  assert.equal(indexState(backend), 'missing');
  assert.equal(indexState(tmpdir()), 'missing');
  await stampShards(project);
  assert.equal(indexState(backend), 'ok');
  assert.deepEqual(staleShards(backend), []);
  write(path.join(backend, 'src/jobs/new.ts'), '//');
  if (reg.isAvailable('jobs')) { assert.equal(indexState(backend), 'stale'); assert.ok(staleShards(backend).includes('jobs')); }
});

test('currentStamps: stable across calls, null for unused inputs', () => {
  const { project } = makeProject();
  const a = currentStamps(project, ['jobs', 'modules']);
  assert.deepEqual(a, currentStamps(project, ['jobs', 'modules']));
  assert.equal(a.jobs.lock, null);
  assert.equal(a.jobs.config, null);
  assert.ok(a.modules.config.startsWith('medusa-config.ts:'));
});

// ---------------------------------------------------------------- build orchestration (injected extractors)
function fake(names, { fail = [], seen = [] } = {}) {
  return {
    available: names,
    ts: tryTs(),
    loader: async (name) => ({
      NAME: name,
      async *extract(ctx) {
        seen.push(name);
        if (fail.includes(name)) throw new Error(`${name} exploded`);
        if (name === 'events') ctx.shard('workflows'); // reading a DEPENDS shard must work
        yield { id: `${name}-1`, kind: name, text: 't', file: 'x', line: 1, origin: 'project', pkg: 'p' };
      },
    }),
  };
}
const buildable = tryTs() ? {} : { skip: 'typescript not installed' };

test('build: stale-only default, --all, --shard closes over dependents, order respects DEPENDS', buildable, async () => {
  const { project, backend } = makeProject();
  const seen = [];
  const f = fake(['workflows', 'events', 'routes', 'jobs'], { seen });
  const r1 = await build(project, f);
  assert.deepEqual(seen, ['jobs', 'routes', 'workflows', 'events']); // ORDER then name, deps first
  assert.deepEqual(Object.keys(r1.built).sort(), ['events', 'jobs', 'routes', 'workflows']);
  const man = store.readManifest(project.outDir);
  assert.equal(man.schema, 1);
  assert.equal(man.shards.workflows.count, 1);
  assert.ok(man.shards.workflows.inputs_hash && man.shards.workflows.built_at && typeof man.shards.workflows.ms === 'number');
  assert.equal(fs.existsSync(path.join(project.outDir, '.lock')), false);

  seen.length = 0;
  const r2 = await build(project, f);
  assert.deepEqual(r2.targets, []); assert.deepEqual(seen, []);

  bump(path.join(backend, 'src/api/store/x/route.ts'));
  seen.length = 0;
  await build(project, f);
  assert.deepEqual(seen, ['routes']);

  seen.length = 0;
  await build(project, { ...f, shards: ['workflows'] });
  assert.deepEqual(seen, ['workflows', 'events']);

  seen.length = 0;
  await build(project, { ...f, all: true });
  assert.equal(seen.length, 4);
  await assert.rejects(build(project, { ...f, shards: ['zones'] }), /not available/);
});

test('build: extractor failure is isolated, recorded, retried; dependents of a failure are skipped', buildable, async () => {
  const { project } = makeProject();
  const f = fake(['workflows', 'events', 'routes'], { fail: ['workflows'] });
  const r = await build(project, f);
  assert.deepEqual(Object.keys(r.built), ['routes']);
  assert.match(r.errors.workflows, /exploded/);
  assert.match(r.errors.events, /dependency 'workflows' failed/);
  const man = store.readManifest(project.outDir);
  assert.equal(man.shards.workflows.error.includes('exploded'), true);
  assert.equal(shardStatus(project, ['workflows', 'routes']).workflows.state, 'missing');
  // next default build retries only the failed ones
  const seen = [];
  const r2 = await build(project, fake(['workflows', 'events', 'routes'], { seen }));
  assert.deepEqual(seen, ['workflows', 'events']);
  assert.deepEqual(r2.errors, {});
  assert.equal(store.readManifest(project.outDir).shards.workflows.error, undefined);
});

test('build: a failing rebuild keeps the previous shard data readable', buildable, async () => {
  const { project } = makeProject();
  await build(project, fake(['routes']));
  const r = await build(project, { ...fake(['routes'], { fail: ['routes'] }), all: true });
  assert.ok(r.errors.routes);
  assert.deepEqual(store.readShardAll(project.outDir, 'routes').map((x) => x.id), ['routes-1']);
});

test('build: held lock -> E_LOCKED exit 4 and nothing written', buildable, async () => {
  const { project } = makeProject();
  write(path.join(project.outDir, '.lock'), JSON.stringify({ pid: process.pid, time: Date.now() }));
  await assert.rejects(build(project, fake(['routes'])), (e) => e instanceof AtlasError && e.exit === 4);
  assert.equal(store.readManifest(project.outDir), null);
});

test('build: ctx contract (root, backend, rel, resolvePkg, parsed, shard, resolveSrc, warn)', buildable, async () => {
  const { project, root } = makeProject();
  write(path.join(root, 'node_modules', '@medusajs', 'medusa', 'package.json'), '{"version":"9.9.9"}');
  write(path.join(project.backend, 'src', 'x.ts'), 'export const a = 1;');
  let seenCtx;
  const loader = async () => ({ NAME: 'jobs', async *extract(ctx) { seenCtx = ctx; ctx.warn('careful'); yield { id: 'j' }; } });
  const lines = [];
  await build(project, { available: ['jobs'], loader, ts: tryTs(), out: { write: (s) => lines.push(s) } });
  const c = seenCtx;
  assert.equal(c.root, root); assert.equal(c.backend, project.backend); assert.equal(c.medusaVersion, '9.9.9');
  assert.equal(c.rel(path.join(root, 'node_modules', 'a.js')), 'node_modules/a.js');
  assert.equal(c.resolvePkg('@medusajs/medusa').version, '9.9.9');
  assert.equal(c.parsed(path.join(project.backend, 'src', 'x.ts')).line(c.parsed(path.join(project.backend, 'src', 'x.ts')).sf), 1);
  assert.equal(typeof c.resolveSrc, 'function');
  assert.ok(lines.some((l) => l.includes('careful')));
  assert.equal(store.readManifest(project.outDir).medusa_version, '9.9.9');
});

test('project root: never climbs past .git or to a stray ancestor lockfile; no cwd fallback', async () => {
  const { findProject: shared } = await import('../../atlas/projroot.mjs');
  const { findProject: viaHooks } = await import('../../hooks/lib/common.mjs');
  const home = tmpdir();
  write(path.join(home, 'package.json'), '{"name":"stray"}'); // stray lock + package.json above the project
  write(path.join(home, 'package-lock.json'), '{}');
  const proj = path.join(home, 'jobs', 'shop');
  write(path.join(proj, '.git', 'HEAD'), 'ref: x');
  write(path.join(proj, 'package.json'), '{"name":"shop"}');
  write(path.join(proj, 'medusa-config.ts'), '');
  for (const f of [findProject, shared, viaHooks]) assert.equal(f(path.join(proj, 'src')).root, proj);
  // no .git at all: a stray ancestor lockfile that does not declare the project as a workspace member is not its root
  const bare = path.join(home, 'bare');
  write(path.join(bare, 'medusa-config.ts'), '');
  assert.equal(findProject(bare).root, bare);
  // workspace member declared by the ancestor: that ancestor is the root, same answer in atlas and hooks
  const { root, backend } = makeProject();
  assert.equal(findProject(backend).root, root);
  assert.equal(viaHooks(backend).root, root);
  // not a Medusa project: null everywhere, no cwd fallback
  const other = tmpdir(); write(path.join(other, 'package.json'), '{}');
  for (const f of [findProject, shared, viaHooks]) assert.equal(f(other), null);
  // a workspace depending on @medusajs/medusa counts as a project
  const dep = tmpdir(); write(path.join(dep, 'package.json'), '{"dependencies":{"@medusajs/medusa":"2.0.0"}}');
  assert.equal(shared(dep).backend, dep);
});
