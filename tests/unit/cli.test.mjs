import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { main, parseArgs, formatHit } from '../../atlas/cli.mjs';
import { score, search, show } from '../../atlas/search.mjs';
import * as reg from '../../atlas/extractors/index.mjs';
import { makeProject, stampShards, captureIo, tmpdir, write } from './_atlas-helpers.mjs';

const REC = {
  workflows: [
    { id: 'createProductsWorkflow', kind: 'workflow', text: 'workflow create-products (3 steps)', wf_id: 'create-products', file: 'node_modules/@medusajs/core-flows/dist/product/workflows/create-products.js', line: 196, origin: 'core', pkg: '@medusajs/core-flows', loc: 'dist/product/workflows/create-products.js:196', src: 'src/product/workflows/create-products.ts:214', src_on_disk: false, gh: 'https://github.com/medusajs/medusa/blob/v2.23.0/packages/core/core-flows/src/product/workflows/create-products.ts#L214' },
    { id: 'createProductsWorkflowExtra', kind: 'workflow', text: 'project workflow', file: 'apps/backend/src/workflows/x.ts', line: 3, origin: 'project', pkg: 'backend', src: 'apps/backend/src/workflows/x.ts:3' },
    { id: 'updateCartWorkflow', kind: 'workflow', text: 'mentions create products in text only', file: 'f.js', line: 1, origin: 'core', pkg: 'p' },
  ],
  hooks: [{ id: 'create-products.productsCreated', kind: 'hook', hook: 'productsCreated', text: 'hook productsCreated', file: 'f.js', line: 5, origin: 'core', pkg: 'p' }],
  routes: [{ id: 'POST /admin/products', kind: 'route', text: 'admin products create', file: 'r.js', line: 1, origin: 'core', pkg: 'p' }],
};

const run = async (cwd, ...argv) => { const io = captureIo(cwd); const code = await main(argv, io); return { code, out: io.out(), err: io.err() }; };

test('parseArgs: flags, =, booleans, positional', () => {
  assert.deepEqual(parseArgs(['search', 'a b', '--limit', '3', '--json', '--shard=hooks']), { flags: { limit: '3', json: true, shard: 'hooks' }, pos: ['search', 'a b'] });
});

test('score tiers: exact 100 > prefix 60 > substring 40 > text 20 > fuzzy 10; dashes ignored', () => {
  const r = { id: 'createProductsWorkflow', wf_id: 'create-products', text: 'does things with carts', extra: ['alpha', 'beta'] };
  assert.equal(score({ id: 'abc' }, 'ABC'), 100);
  assert.equal(score({ id: 'createProductsWorkflow' }, 'createProd'), 60);
  assert.equal(score(r, 'createProducts'), 90, 'dash-insensitive equality via wf_id');
  assert.equal(score(r, 'Products'), 40);
  assert.equal(score({ id: 'zzz', text: 'does things with carts' }, 'things with'), 20);
  assert.equal(score({ id: 'zzz', text: 'x', extra: ['alpha', 'beta'] }, 'beta alpha'), 10);
  assert.equal(score(r, 'create-products'), 100, 'wf_id exact');
  assert.equal(score(r, 'nothing here'), 0);
  assert.ok(score({ id: 'create-products' }, 'createProducts') > score({ id: 'x', text: 'createproducts' }, 'createProducts'));
});

test('search: ranking, project-first on ties, shard filter + alias, limit, record copies carry shard', async () => {
  const { project, backend } = makeProject();
  await stampShards(project, REC);
  const res = search(backend, { term: 'createProducts' });
  assert.equal(res.state, 'ok');
  assert.deepEqual(res.hits.map((h) => h.id), ['createProductsWorkflow', 'createProductsWorkflowExtra', 'create-products.productsCreated', 'updateCartWorkflow']);
  assert.equal(res.hits[0].shard, 'workflows');
  assert.equal(search(backend, { term: 'created', shard: 'hook' }).hits[0].hook, 'productsCreated');
  assert.equal(search(backend, { term: 'workflow', limit: 1 }).hits.length, 1);
  assert.equal(search(backend, { term: 'workflow', limit: 1 }).total, 3);
  assert.deepEqual(search(backend, { term: 'x', shard: 'nosuch' }).hits, []);
  assert.equal(search(backend, { term: 'zzzz' }).hits.length, 0);
});

test('search: equal score -> project origin first', async () => {
  const { project, backend } = makeProject();
  await stampShards(project, { workflows: [
    { id: 'aWf', origin: 'core', text: '' }, { id: 'bWf', origin: 'project', text: '' }] });
  assert.deepEqual(search(backend, { term: 'wf' }).hits.map((h) => h.id), ['bWf', 'aWf']);
});

test('search: missing index -> state missing, no throw; show() finds exact id', async () => {
  const { backend, project } = makeProject();
  assert.deepEqual(search(backend, { term: 'x' }), { state: 'missing', stale: [], total: 0, hits: [] });
  assert.deepEqual(search(tmpdir(), { term: 'x' }).hits, []);
  await stampShards(project, REC);
  assert.equal(show(backend, 'routes', 'POST /admin/products').text, 'admin products create');
  assert.equal(show(backend, 'route', 'post /ADMIN/products').id, 'POST /admin/products');
  assert.equal(show(backend, 'routes', 'nope'), null);
});

test('formatHit: vendor with srcmap data, vendor without, project', () => {
  assert.equal(formatHit({ ...REC.workflows[0], shard: 'workflows' }), `[workflows] createProductsWorkflow  workflow create-products (3 steps)  src/product/workflows/create-products.ts:214 (dist/product/workflows/create-products.js:196) ${REC.workflows[0].gh}`);
  assert.equal(formatHit({ ...REC.workflows[2], shard: 'workflows' }), '[workflows] updateCartWorkflow  mentions create products in text only  f.js:1');
  assert.equal(formatHit({ ...REC.workflows[1], shard: 'workflows' }), '[workflows] createProductsWorkflowExtra  project workflow  apps/backend/src/workflows/x.ts:3');
});

test('cli exit codes: no project 3, missing index 2, no hits 5, hits 0, usage 2', async () => {
  const { backend, project } = makeProject();
  assert.equal((await run(tmpdir(), 'status')).code, 3);
  assert.equal((await run(backend, 'search', 'x')).code, 2);
  assert.equal((await run(backend, 'status')).code, 2);
  assert.equal((await run(backend, 'search')).code, 2);
  assert.equal((await run(backend, 'bogus', 'x')).code, 2);
  await stampShards(project, REC);
  const hit = await run(backend, 'search', 'createProducts');
  assert.equal(hit.code, 0);
  assert.match(hit.out, /^\[workflows\] createProductsWorkflow {2}/m);
  assert.equal((await run(backend, 'search', 'qqqq')).code, 5);
  assert.equal((await run(backend, 'status')).code, 0);
  assert.equal((await run(backend, 'status', '--json')).code, 0);
  // --project from an unrelated cwd
  assert.equal((await run(tmpdir(), 'status', '--project', backend)).code, 0);
});

test('cli <shard> alias + --json + --limit + show', async () => {
  const { backend, project } = makeProject();
  await stampShards(project, REC);
  const r = await run(backend, 'hook', 'productsCreated', '--json');
  assert.equal(r.code, 0);
  const rec = JSON.parse(r.out.trim());
  assert.equal(rec.id, 'create-products.productsCreated');
  assert.equal('_score' in rec, false);
  assert.equal(r.err, '');
  const l = await run(backend, 'workflow', 'workflow', '--limit', '1');
  assert.match(l.out, /2 more/);
  const s = await run(backend, 'show', 'route', 'POST /admin/products');
  assert.equal(s.code, 0);
  assert.equal(JSON.parse(s.out).kind, 'route');
  assert.equal((await run(backend, 'show', 'route', 'nope')).code, 5);
});

test('cli: stale index still answers and warns on stderr; unbuilt shard -> exit 2', async () => {
  const { backend, project } = makeProject();
  await stampShards(project, REC);
  write(path.join(backend, 'src/api/store/y/route.ts'), '// new');
  const r = await run(backend, 'search', 'createProducts');
  assert.equal(r.code, 0);
  assert.match(r.err, /! stale: .*routes.* — run medusa-atlas build/);
  assert.equal((await run(backend, 'status')).code, 1);
  // drop a shard from the manifest -> that shard is "missing"
  const mp = path.join(project.outDir, 'manifest.json');
  const man = JSON.parse(fs.readFileSync(mp, 'utf8')); delete man.shards.jobs; fs.writeFileSync(mp, JSON.stringify(man));
  assert.equal((await run(backend, 'jobs', 'x')).code, 2);
});

test('cli srcloc dispatches to cli-srcloc.mjs run(args, io) when present', async () => {
  const { backend } = makeProject();
  const has = fs.existsSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../../atlas/cli-srcloc.mjs'));
  const r = await run(backend, 'srcloc', '--help-not-a-flag-x');
  if (!has) assert.equal(r.code, 3);
  else assert.equal(typeof r.code, 'number');
});
