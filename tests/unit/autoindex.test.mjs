// Atlas index state machine: fresh / stale-usable / unusable, background rebuild, generations, gate (SMALL, gate-diff).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findProject } from '../../atlas/common.mjs';
import * as store from '../../atlas/store.mjs';
import { indexHealth, indexState } from '../../atlas/index.mjs';
import { build, buildStaged } from '../../atlas/build.mjs';
import { main } from '../../atlas/cli.mjs';
import * as gate from '../../atlas/gate.mjs';
import * as reg from '../../atlas/extractors/index.mjs';
import { makeProject, stampShards, write, tmpdir, tryTs, captureIo } from './_atlas-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOKS = path.join(ROOT, 'hooks');
let tick = 1;
const bump = (f) => { const t = new Date(Date.now() + 5000 * tick++); fs.utimesSync(f, t, t); };
const ALL = reg.available();
const buildable = tryTs() ? {} : { skip: 'typescript not installed' };

/** Fresh stamped index on a throwaway project. */
async function fresh() {
  const p = makeProject();
  await stampShards(p.project);
  return p;
}
const manifestFile = (p) => path.join(p.project.outDir, 'manifest.json');

// ------------------------------------------------------------------ index states
test('indexHealth: fresh, then stale-usable on src / config change', async () => {
  const p = await fresh();
  assert.deepEqual(indexHealth(p.project.root), { state: 'fresh', reasons: [], shards: [] });
  assert.equal(indexState(p.project.root), 'ok');
  bump(path.join(p.backend, 'src/workflows/a.ts'));
  let h = indexHealth(p.project.root);
  assert.equal(h.state, 'stale');
  assert.ok(h.reasons.includes('src') && h.shards.includes('workflows'));
  assert.equal(indexState(p.project.root), 'stale');
  bump(path.join(p.backend, 'medusa-config.ts'));
  h = indexHealth(p.project.root);
  assert.equal(h.state, 'stale');
  assert.ok(h.reasons.includes('medusa-config'));
});

test('indexHealth: lockfile change, schema mismatch, missing and corrupt manifests are unusable', async () => {
  const p = await fresh();
  write(path.join(p.root, 'package-lock.json'), '{"lock":2}');
  let h = indexHealth(p.project.root);
  assert.deepEqual([h.state, h.cause], ['unusable', 'lockfile']);
  assert.equal(indexState(p.project.root), 'stale', 'legacy view: still answers');
  write(path.join(p.root, 'package-lock.json'), '{"lock":1}');
  assert.equal(indexHealth(p.project.root).state, 'fresh');

  const man = JSON.parse(fs.readFileSync(manifestFile(p), 'utf8'));
  write(manifestFile(p), JSON.stringify({ ...man, schema: store.SCHEMA_VERSION + 1 }));
  h = indexHealth(p.project.root);
  assert.deepEqual([h.state, h.cause], ['unusable', 'schema']);
  assert.equal(indexState(p.project.root), 'missing');

  for (const bad of ['{not json', '[]', 'null', '{"schema":1}', '{"schema":1,"shards":5}', '']) {
    write(manifestFile(p), bad);
    h = indexHealth(p.project.root);
    assert.deepEqual([h.state, h.cause], ['unusable', 'corrupt'], JSON.stringify(bad));
    assert.equal(indexState(p.project.root), 'missing');
  }
  fs.rmSync(manifestFile(p));
  assert.equal(indexHealth(p.project.root).cause, 'missing');
  assert.equal(indexHealth(tmpdir()).state, 'unusable', 'not a project never throws');
});

test('indexHealth: manifest entries of the wrong type never throw', async () => {
  const p = await fresh();
  write(manifestFile(p), JSON.stringify({ schema: 1, shards: { workflows: 7, routes: { inputs: 'x', built_ms: 'y' }, jobs: null } }));
  assert.doesNotThrow(() => indexHealth(p.project.root));
  assert.ok(['stale', 'unusable'].includes(indexHealth(p.project.root).state));
});

// ------------------------------------------------------------------ hooks over the real atlas module
let tmp, home;
const sessions = new Set();
const sid = () => { const s = `a${tick++}-${process.pid}`; sessions.add(s); return s; };
function hook(name, payload, env = {}) {
  const r = spawnSync('node', [path.join(HOOKS, `${name}.mjs`)], {
    input: JSON.stringify(payload),
    env: { ...process.env, HOME: home, AAXIS_MEDUSA_ENFORCE: '', AAXIS_MEDUSA_ATLAS_MODULE: '', AAXIS_MEDUSA_AUTO_REBUILD: '', ...env },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `${name} exits 0: ${r.stderr}`);
  const out = r.stdout.trim() ? JSON.parse(r.stdout) : null;
  return { out, hso: (out && out.hookSpecificOutput) || {} };
}
const editP = (p, s, rel) => ({ session_id: s, cwd: p.backend, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(p.backend, rel), content: 'x' } });
const queried = (p, s) => hook('posttooluse_bash', { session_id: s, cwd: p.backend, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'medusa-atlas search product' }, tool_response: { stdout: '' } });
const stopP = (p, extra = {}) => ({ session_id: sid(), cwd: p.backend, hook_event_name: 'Stop', ...extra });

test.before(() => { tmp = tmpdir('medusa-auto-'); home = path.join(tmp, 'home'); fs.mkdirSync(home, { recursive: true }); });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('edit gate: fresh is silent, stale-usable allows and warns once per session', async () => {
  const p = await fresh();
  const s = sid();
  queried(p, s);
  const a = hook('pretooluse_edit', editP(p, s, 'src/workflows/a.ts'));
  assert.equal(a.hso.permissionDecision, undefined);
  assert.equal(a.out?.systemMessage, undefined);
  bump(path.join(p.backend, 'src/workflows/a.ts'));
  const b = hook('pretooluse_edit', editP(p, s, 'src/workflows/a.ts'));
  assert.notEqual(b.hso.permissionDecision, 'deny');
  assert.match(b.out.systemMessage, /may be stale/);
  const c = hook('pretooluse_edit', editP(p, s, 'src/workflows/a.ts'));
  assert.doesNotMatch(JSON.stringify(c.out), /may be stale/, 'one warning per session');
  const d = hook('pretooluse_edit', editP(p, sid(), 'src/workflows/a.ts')); // another session, not yet queried: query-first still applies
  assert.equal(d.hso.permissionDecision, 'deny');
  assert.match(d.hso.permissionDecisionReason, /medusa-atlas search/);
});

test('edit gate: unusable index denies extension files only; ENFORCE=0 is advisory', async () => {
  const p = await fresh();
  const s = sid();
  queried(p, s);
  const breakers = {
    missing: () => fs.rmSync(manifestFile(p)),
    corrupt: () => write(manifestFile(p), '{"sha'),
    lockfile: () => write(path.join(p.root, 'package-lock.json'), '{"lock":99}'),
  };
  for (const [name, brk] of Object.entries(breakers)) {
    await stampShards(p.project);
    write(path.join(p.root, 'package-lock.json'), '{"lock":1}');
    await stampShards(p.project);
    brk();
    for (const rel of ['src/workflows/a.ts', 'src/modules/blog/service.ts', 'medusa-config.ts']) {
      const r = hook('pretooluse_edit', editP(p, s, rel));
      assert.equal(r.hso.permissionDecision, 'deny', `${name} ${rel}`);
      assert.match(r.hso.permissionDecisionReason, /medusa-atlas build/, name);
    }
    for (const rel of ['src/lib/util.ts', 'README.md', 'src/workflows/a.test.ts']) assert.notEqual(hook('pretooluse_edit', editP(p, s, rel)).hso.permissionDecision, 'deny', `${name} ${rel}`);
    assert.match(hook('pretooluse_edit', editP(p, s, 'src/workflows/a.ts'), { AAXIS_MEDUSA_ENFORCE: '0' }).hso.additionalContext, /advisory/);
  }
});

test('schema mismatch denies extension edits', async () => {
  const p = await fresh();
  const man = JSON.parse(fs.readFileSync(manifestFile(p), 'utf8'));
  write(manifestFile(p), JSON.stringify({ ...man, schema: 99 }));
  const s = sid(); queried(p, s);
  assert.equal(hook('pretooluse_edit', editP(p, s, 'src/jobs/j.ts')).hso.permissionDecision, 'deny');
});

test('a corrupt manifest never crashes any hook', async () => {
  const p = await fresh();
  for (const bad of ['{"sha', '[]', '{"schema":1,"shards":{"workflows":7}}']) {
    write(manifestFile(p), bad);
    const s = sid();
    for (const [name, payload] of [
      ['sessionstart', { session_id: s, cwd: p.backend, hook_event_name: 'SessionStart', source: 'startup' }],
      ['subagentstart', { session_id: s, cwd: p.backend, hook_event_name: 'SubagentStart' }],
      ['pretooluse_edit', editP(p, s, 'src/workflows/a.ts')],
      ['stop', stopP(p)],
      ['posttooluse_bash', { session_id: s, cwd: p.backend, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm install x' }, tool_response: {} }],
    ]) hook(name, payload, { AAXIS_MEDUSA_AUTO_REBUILD: '0' }); // hook() asserts exit 0 and parseable output
  }
});

// ------------------------------------------------------------------ background reindex: one detached spawn
function fakeBin(name) {
  const log = path.join(tmp, `${name}.log`);
  const bin = path.join(tmp, `${name}.mjs`);
  fs.writeFileSync(bin, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');`);
  return { env: { AAXIS_MEDUSA_REBUILD_BIN: bin }, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) };
}
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitFor = (fn, ms = 4000) => { for (let t = 0; t < ms && !fn(); t += 50) wait(50); return fn(); };

test('Stop spawns exactly one detached rebuild for a stale index; repeats within 60s, SessionStart and a running build do not', async () => {
  const p = await fresh();
  const f = fakeBin('one');
  hook('stop', stopP(p), f.env);
  assert.equal(hook('stop', stopP(p), f.env).out, null, 'fresh index: nothing');
  assert.equal(f.calls().length, 0, 'fresh index: no spawn');

  bump(path.join(p.backend, 'src/api/store/x/route.ts'));
  hook('stop', stopP(p), f.env);
  assert.ok(waitFor(() => f.calls().length === 1), 'spawned');
  assert.match(f.calls()[0], /build --project .* --background$/);
  hook('stop', stopP(p), f.env);
  const ss = hook('sessionstart', { session_id: sid(), cwd: p.backend, source: 'startup' }, f.env);
  assert.match(ss.hso.additionalContext, /atlas index: STALE.*Reindexing in the background/);
  wait(400);
  assert.equal(f.calls().length, 1, 'one spawn only');
  const kick = JSON.parse(fs.readFileSync(path.join(p.root, '.medusa-ai/atlas/.rebuild-kick.json'), 'utf8'));
  assert.ok(kick.ts > 0);
});

test('no spawn while a build holds the lock, for a subagent stop, when disabled, or when the index is unusable', async () => {
  const p = await fresh();
  const f = fakeBin('none');
  bump(path.join(p.backend, 'src/api/store/x/route.ts'));
  hook('stop', stopP(p, { hook_event_name: 'SubagentStop' }), f.env);
  hook('stop', stopP(p, { agent_id: 'sub1' }), f.env);
  hook('stop', stopP(p), { ...f.env, AAXIS_MEDUSA_AUTO_REBUILD: '0' });
  write(path.join(p.root, '.medusa-ai/atlas/.lock'), JSON.stringify({ pid: process.pid, time: Date.now() }));
  hook('stop', stopP(p), f.env);
  fs.rmSync(path.join(p.root, '.medusa-ai/atlas/.lock'));
  write(path.join(p.root, 'package-lock.json'), '{"lock":7}'); // lockfile changed -> unusable, not stale-usable
  hook('stop', stopP(p), f.env);
  wait(500);
  assert.equal(f.calls().length, 0);
});

test('a failed earlier rebuild is reported by Stop and retried (old index kept)', async () => {
  const p = await fresh();
  const f = fakeBin('retry');
  bump(path.join(p.backend, 'src/jobs/j.ts'));
  write(path.join(p.root, '.medusa-ai/atlas/.rebuild-failed.json'), JSON.stringify({ count: 2, ts: Date.now(), reason: 'Error: boom' }));
  const r = hook('stop', stopP(p), f.env);
  assert.match(r.out.systemMessage, /failed 2 time\(s\) \(Error: boom\).*old index kept, retrying/);
  assert.ok(waitFor(() => f.calls().length === 1), 'retried');
});

// ------------------------------------------------------------------ staged rebuild + generations
function fake(names, { fail = [], per = 3, seen = [] } = {}) {
  return {
    available: names,
    ts: tryTs(),
    loader: async (name) => ({
      NAME: name,
      async *extract() {
        seen.push(name);
        if (fail.includes(name)) throw new Error(`${name} exploded`);
        for (let i = 0; i < per; i++) yield { id: `${name}-${i}`, kind: name, text: 't', file: 'x', line: 1, origin: 'project', pkg: 'p' };
      },
    }),
  };
}
const gens = (p) => { try { return fs.readdirSync(path.join(p.root, '.medusa-ai/atlas/gen')).sort(); } catch { return []; } };
const pointer = (p) => fs.readFileSync(path.join(p.root, '.medusa-ai/atlas/current'), 'utf8').trim();

test('flat index keeps working and migrates to a generation on the first staged rebuild', buildable, async () => {
  const { project, backend, root } = makeProject();
  const f = fake(ALL);
  await build(project, f); // flat layout
  assert.equal(project.outDir, path.join(root, '.medusa-ai/atlas'));
  assert.equal(indexHealth(project).state, 'fresh');
  assert.deepEqual(store.readShardAll(project.outDir, 'routes').length, 3);

  assert.equal(await buildStaged(project, f), 'fresh', 'nothing stale: no new generation');
  assert.deepEqual(gens({ root }), []);

  bump(path.join(backend, 'src/api/store/x/route.ts'));
  assert.equal(await buildStaged(project, f), 'built');
  assert.equal(gens({ root }).length, 1);
  assert.match(pointer({ root }), /^gen\/[\w.-]+$/);
  const live = findProject(backend);
  assert.equal(live.outDir, path.join(root, '.medusa-ai/atlas', pointer({ root })));
  assert.equal(store.readShardAll(live.outDir, 'routes').length, 3);
  assert.equal(store.readShardAll(live.outDir, 'jobs').length, 3, 'unchanged shards are carried over');
  assert.equal(indexHealth(root).state, 'fresh');
  assert.ok(fs.existsSync(path.join(root, '.medusa-ai/atlas/routes.jsonl')), 'flat files stay for in-flight readers until the next flip');

  bump(path.join(backend, 'src/api/store/x/route.ts'));
  assert.equal(await buildStaged(findProject(backend), f), 'built');
  assert.equal(gens({ root }).length, 2, 'previous generation kept, older removed');
  assert.equal(fs.existsSync(path.join(root, '.medusa-ai/atlas/routes.jsonl')), false, 'flat files removed after the second flip');
  assert.equal(fs.existsSync(path.join(root, '.medusa-ai/atlas/manifest.json')), false);
  assert.equal(indexHealth(root).state, 'fresh');
  assert.equal(fs.existsSync(path.join(root, '.medusa-ai/atlas/.rebuild-failed.json')), false);
});

test('staged rebuild keeps shard dependencies across generations (dependents rebuilt with their dependency)', buildable, async () => {
  const { project, backend, root } = makeProject();
  const names = ALL;
  await build(project, fake(names));
  bump(path.join(backend, 'src/workflows/a.ts'));
  const seen = [];
  assert.equal(await buildStaged(project, fake(names, { seen })), 'built');
  assert.ok(seen.includes('workflows') && seen.includes('events') && !seen.includes('routes'), seen.join());
  bump(path.join(backend, 'src/workflows/a.ts'));
  seen.length = 0;
  assert.equal(await buildStaged(findProject(backend), fake(names, { seen })), 'built');
  assert.ok(seen.includes('workflows') && seen.includes('events') && !seen.includes('routes'), seen.join());
  assert.equal(indexHealth(root).state, 'fresh');
});

test('failed staged rebuild keeps the old index, records .rebuild-failed.json, retries, then clears it', buildable, async () => {
  const { project, backend, root } = makeProject();
  await build(project, fake(ALL));
  bump(path.join(backend, 'src/api/store/x/route.ts'));
  const before = fs.readFileSync(path.join(project.outDir, 'manifest.json'), 'utf8');
  assert.equal(await buildStaged(project, fake(ALL, { fail: ['routes'] })), 'failed');
  const base = path.join(root, '.medusa-ai/atlas');
  assert.equal(JSON.parse(fs.readFileSync(path.join(base, '.rebuild-failed.json'), 'utf8')).count, 1);
  assert.match(JSON.parse(fs.readFileSync(path.join(base, '.rebuild-failed.json'), 'utf8')).reason, /routes exploded/);
  assert.equal(fs.readFileSync(path.join(project.outDir, 'manifest.json'), 'utf8'), before, 'live manifest untouched');
  assert.equal(store.readShardAll(project.outDir, 'routes').length, 3);
  assert.deepEqual(gens({ root }), [], 'no staging dir left');
  assert.equal(fs.existsSync(path.join(base, '.lock')), false);
  assert.equal(indexHealth(root).state, 'stale');
  assert.equal(await buildStaged(project, fake(ALL, { fail: ['routes'] })), 'failed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(base, '.rebuild-failed.json'), 'utf8')).count, 2);
  assert.equal(await buildStaged(project, fake(ALL)), 'built');
  assert.equal(fs.existsSync(path.join(base, '.rebuild-failed.json')), false);
  assert.equal(indexHealth(root).state, 'fresh');
});

test('staged rebuild does not start while another build holds the lock', buildable, async () => {
  const { project, backend, root } = makeProject();
  await build(project, fake(ALL));
  bump(path.join(backend, 'src/api/store/x/route.ts'));
  write(path.join(root, '.medusa-ai/atlas/.lock'), JSON.stringify({ pid: process.pid, time: Date.now() }));
  const seen = [];
  assert.equal(await buildStaged(project, fake(ALL, { seen })), 'running');
  assert.deepEqual(seen, []);
});

test('readers always see one complete generation while rebuilds flip underneath them', buildable, async () => {
  const { project, backend, root } = makeProject();
  let k = 0;
  const growing = () => ({
    available: ['routes'], ts: tryTs(),
    loader: async () => ({ NAME: 'routes', async *extract() { k++; for (let i = 0; i < k * 40; i++) { if (i % 10 === 0) await new Promise((r) => setImmediate(r)); yield { id: `r${k}-${i}`, kind: 'routes', text: 't', file: 'x', line: 1, origin: 'project', pkg: 'p' }; } } }),
  });
  await build(project, growing());
  let running = true, reads = 0;
  const gensSeen = new Set();
  const reader = (async () => {
    while (running) {
      const live = findProject(backend); // resolve once per query
      const man = store.readManifest(live.outDir);
      const recs = store.readShardAll(live.outDir, 'routes');
      assert.equal(recs.length, man.shards.routes.count, `manifest and shard agree in ${live.outDir}`);
      assert.equal(new Set(recs.map((r) => r.id.split('-')[0])).size, 1, 'records come from one build');
      gensSeen.add(live.outDir); reads++;
      await new Promise((r) => setImmediate(r));
    }
  })();
  try {
    for (let i = 0; i < 4; i++) { bump(path.join(backend, 'src/api/store/x/route.ts')); assert.equal(await buildStaged(findProject(backend), growing()), 'built'); }
  } finally { running = false; }
  await reader;
  assert.ok(reads > 5 && gensSeen.size >= 2, `reads ${reads}, generations ${gensSeen.size}`);
  assert.equal(gens({ root }).length, 2);
  // a reader that resolved just before a flip still reads the retained previous generation completely
  const old = findProject(backend);
  bump(path.join(backend, 'src/api/store/x/route.ts'));
  await buildStaged(findProject(backend), growing());
  assert.equal(store.readShardAll(old.outDir, 'routes').length, store.readManifest(old.outDir).shards.routes.count);
});

test('pointer file: garbage or a dangling target falls back to the flat index; CLI status reports health', buildable, async () => {
  const { project, root, backend } = makeProject();
  await build(project, fake(ALL));
  write(path.join(root, '.medusa-ai/atlas/current'), '../../etc');
  assert.equal(findProject(backend).outDir, project.outDir);
  write(path.join(root, '.medusa-ai/atlas/current'), 'gen/nope');
  assert.equal(findProject(backend).outDir, project.outDir);
  const io = captureIo(backend);
  await main(['status', '--json'], io);
  assert.ok(JSON.parse(io.out()).health.state);
});

// ------------------------------------------------------------------ architect-gate: SMALL exemption, gate-diff
test('SMALL change: at most 3 files outside .medusa-ai, no risk path, no risk construct', () => {
  const small = (paths, added = '') => gate.isSmallChange(paths, added).small;
  assert.equal(small(['src/subscribers/a.ts', 'src/jobs/j.ts', 'src/admin/widgets/w.tsx']), true);
  assert.equal(small(['src/jobs/j.ts', '.medusa-ai/task/X/plan.md', '.medusa-ai/notes/n.md', '.medusa-ai/x', 'src/api/store/x/route.ts', 'a.ts', 'b.ts']), false, 'a.ts, b.ts and two others > 3');
  assert.equal(small(['.medusa-ai/a.md', '.medusa-ai/b.md', 'src/jobs/j.ts']), true, '.medusa-ai files do not count');
  assert.equal(small(['a.ts', 'b.ts', 'c.ts', 'd.ts']), false, 'four files');
  assert.equal(small([]), true);
  for (const risky of ['apps/backend/medusa-config.ts', 'medusa-config.js', 'src/modules/blog/models/post.ts', 'src/modules/blog/migrations/Migration1.ts', 'src/workflows/create.ts', 'src/workflows/hooks/h.ts',
    'src/api/middlewares.ts', 'src/api/admin/custom/middlewares.ts', 'src/links/blog-product.ts', 'package.json', 'apps/backend/package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', '.env', '.env.local', 'apps/backend/.env.test']) {
    assert.equal(small([risky]), false, risky);
  }
  for (const ok of ['src/api/store/x/route.ts', 'src/modules/blog/service.ts', 'src/modules/blog/index.ts', 'src/subscribers/s.ts', 'src/jobs/j.ts', 'README.md', 'src/api/middlewares-doc.md/x.ts', 'src/modules/blog/models-notes/x.ts', 'src/environment.ts']) {
    assert.equal(small([ok]), true, ok);
  }
  assert.equal(small(['src/modules/blog/service.ts'], '+class Blog extends MedusaService({ Post }) {}\n'), true);
  assert.equal(small(['src/modules/blog/service.ts'], '+class MyProducts extends ProductModuleService {}\n'), false, 'overrides a module service');
  assert.equal(small(['src/modules/blog/index.ts'], '+export const overrideProductService = 1\n'), false);
  assert.equal(small(['src/jobs/j.ts'], '+import x from "node_modules/@medusajs/core-flows/dist/x"\n'), false, 'patches @medusajs');
  assert.equal(small(['src/jobs/j.ts'], '+ // patch-package applied\n'), false);
  assert.equal(small(['src/jobs/j.ts'], '-class A extends ProductModuleService {}\n'), true, 'removed lines do not count');
});

test('gate CLI: small / check treat SMALL as passing without a verdict; larger plans need an approved verdict', async () => {
  const d = tmpdir('gate-');
  const plan = path.join(d, 'plan.md');
  write(plan, '# Plan\n\n## Extension points\n\nhook A\n');
  const run = async (...a) => { const io = captureIo(d); const code = await main(a, io); return { code, out: io.out() + io.err() }; };
  let r = await run('gate', 'check', '--plan', plan, '--files', 'src/jobs/j.ts,src/subscribers/s.ts');
  assert.deepEqual([r.code, /gate: small/.test(r.out)], [0, true]);
  r = await run('gate', 'check', '--plan', plan, '--files', 'src/workflows/a.ts');
  assert.deepEqual([r.code, /gate: missing/.test(r.out)], [1, true]);
  write(path.join(d, 'architect-gate.md'), 'Verdict: rejected\n\n- blocker\n');
  r = await run('gate', 'check', '--plan', plan, '--files', 'src/workflows/a.ts');
  assert.deepEqual([r.code, /gate: rejected/.test(r.out)], [1, true]);
  write(path.join(d, 'architect-gate.md'), 'Verdict: approved\n');
  r = await run('gate', 'check', '--plan', plan, '--files', 'src/workflows/a.ts');
  assert.deepEqual([r.code, /gate: approved/.test(r.out)], [0, true]);
  r = await run('gate', 'check', '--plan', plan, '--files', 'a.ts,b.ts,c.ts,d.ts');
  assert.equal(r.code, 0, 'approved verdict still passes a larger change');
  assert.equal((await run('gate', 'small', '--files', 'a.ts,b.ts,c.ts,d.ts')).code, 1);
  assert.equal((await run('gate', 'small', '--files', 'package.json')).code, 1);
  assert.equal((await run('gate', 'small', '--files', 'src/jobs/j.ts')).code, 0);
  assert.equal((await run('gate', 'bogus')).code, 2);
});

test('gate-diff / gate-record: a replan re-gates only changed and new sections', async () => {
  const d = tmpdir('gate-');
  const plan = path.join(d, 'plan.md');
  const verdict = path.join(d, 'architect-gate.md');
  write(plan, '# Plan\n\n## Root cause\n\nstale cache\n\n## Extension points\n\nhook A\n\n## Tests\n\nint test\n');
  assert.equal(gate.gateDiff(plan).recorded, false, 'nothing recorded: gate everything');
  assert.equal(gate.gateRecord(plan), false, 'no verdict file');
  write(verdict, 'Verdict: rejected\n');
  assert.equal(gate.gateRecord(plan), false, 'rejected verdicts record nothing');
  write(verdict, 'Verdict: approved\n\nfindings: none\n');
  assert.equal(gate.gateRecord(plan), true);
  assert.equal(gate.gateRecord(plan), true, 'idempotent: lines are replaced, not appended');
  assert.equal((fs.readFileSync(verdict, 'utf8').match(/^Approved-Section:/gm) || []).length, 4);
  let df = gate.gateDiff(plan);
  assert.equal(df.recorded, true);
  assert.deepEqual([df.changed, df.new, df.removed], [[], [], []]);
  assert.deepEqual(df.unchanged, ['Plan', 'Root cause', 'Extension points', 'Tests']);
  write(plan, '# Plan\n\n## Root cause\n\nstale   cache\n\n## Extension points\n\nhook B instead\n\n## Rollout\n\nnew\n');
  df = gate.gateDiff(plan);
  assert.deepEqual(df.changed, ['Extension points']);
  assert.deepEqual(df.new, ['Rollout']);
  assert.deepEqual(df.removed, ['Tests']);
  assert.deepEqual(df.unchanged, ['Plan', 'Root cause'], 'whitespace-only edits do not change a section');
  const io = captureIo(d);
  assert.equal(await main(['gate', 'diff', '--plan', plan], io), 0);
  assert.match(io.out(), /changed: Extension points\nnew: Rollout\nremoved: Tests/);
  assert.equal(await main(['gate', 'record', '--plan', plan], captureIo(d)), 0);
  assert.deepEqual(gate.gateDiff(plan).changed, []);
});

test('gate small: importing Medusa internals is a risk construct, public entry points are not', () => {
  const d = tmpdir('gitgate-int-');
  const git = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  write(path.join(d, 'README.md'), 'x'); write(path.join(d, 'src/jobs/j.ts'), 'export const x = 1\n'); git('add', '.'); git('commit', '-qm', 'init');
  const f = path.join(d, 'src/jobs/j.ts');
  const small = () => { const c = gate.gitChange(d); return gate.isSmallChange(c.paths, c.added); };
  const bad = ['import x from "@medusajs/medusa/dist/foo"', 'const y = require("@medusajs/medusa/dist/x")', 'const z = await import("@medusajs/medusa/src/a")', 'export { a } from "@medusajs/medusa/dist/b"'];
  const ok = ['import { Modules } from "@medusajs/framework/utils"', 'import { x } from "@medusajs/medusa/core-flows"', 'import m from "@medusajs/medusa"', 'import s from "@medusajs/js-sdk"', '// see @medusajs/medusa/dist/foo for details'];
  for (const line of bad) {
    write(f, `${line}\n`); // tracked file, modified
    assert.deepEqual(small(), { small: false, reason: 'imports Medusa internals' }, line);
    write(f, 'export const x = 1\n'); write(path.join(d, 'src/jobs/new.ts'), `${line}\n`); // untracked file
    assert.equal(small().small, false, `untracked: ${line}`);
    fs.rmSync(path.join(d, 'src/jobs/new.ts'));
  }
  for (const line of ok) { write(f, `${line}\n`); assert.equal(small().small, true, line); }
});

test('gate small: untracked files count by content and path, not just by name', () => {
  const d = tmpdir('gitgate-');
  const git = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  write(path.join(d, 'README.md'), 'x'); git('add', '.'); git('commit', '-qm', 'init');
  const small = () => { const c = gate.gitChange(d); return gate.isSmallChange(c.paths, c.added).small; };
  assert.equal(small(), true);
  write(path.join(d, 'src/subscribers/new.ts'), 'export const x = 1\n');
  assert.equal(small(), true, 'harmless untracked file');
  write(path.join(d, 'src/subscribers/new.ts'), 'class Y extends ProductModuleService {}\n');
  assert.equal(small(), false, 'untracked service override');
  write(path.join(d, 'src/subscribers/new.ts'), 'export const x = 1\n');
  write(path.join(d, 'src/workflows/w.ts'), 'export const w = 1\n');
  assert.equal(small(), false, 'untracked risk path');
});

test('gate small CLI: every not-SMALL reason prints with exactly one "not SMALL: " prefix', async () => {
  const d = tmpdir('gate-prefix-');
  const git = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  write(path.join(d, 'README.md'), 'x'); write(path.join(d, 'src/jobs/j.ts'), 'export const x = 1\n'); git('add', '.'); git('commit', '-qm', 'init');
  const f = path.join(d, 'src/jobs/j.ts');
  const run = async (...a) => { const io = captureIo(d); const code = await main(['gate', 'small', ...a], io); return { code, out: io.out() }; };
  const cases = [
    [() => run('--files', 'a.ts,b.ts,c.ts,d.ts'), /^not SMALL: 4 files \(max 3\)\n$/],
    [() => run('--files', 'src/workflows/a.ts'), /^not SMALL: risk path src\/workflows\/a\.ts\n$/],
    [() => { write(f, 'class A extends ProductModuleService {}\n'); return run(); }, /^not SMALL: adds a module service override or @medusajs patch\n$/],
    [() => { write(f, 'import x from "@medusajs/medusa/dist/foo"\n'); return run(); }, /^not SMALL: imports Medusa internals\n$/],
  ];
  for (const [go, re] of cases) {
    const r = await go();
    assert.equal(r.code, 1);
    assert.match(r.out, re);
  }
});
