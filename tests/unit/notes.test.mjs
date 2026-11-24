import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../../atlas/cli.mjs';
import { build } from '../../atlas/build.mjs';
import { shardStatus } from '../../atlas/index.mjs';
import * as notes from '../../atlas/notes.mjs';
import * as memory from '../../atlas/memory.mjs';
import { satisfies, parseRange } from '../../atlas/semver.mjs';
import { makeProject, stampShards, captureIo, tmpdir, write } from './_atlas-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = tmpdir('notes-home-');
process.env.HOME = HOME; // os.homedir() (memory dirs, backups) follows HOME

const REC = {
  workflows: [{ id: 'createBlogWorkflow', wf_id: 'create-blog', kind: 'workflow', text: 'workflow create-blog', file: 'apps/backend/src/workflows/create-blog.ts', line: 3, origin: 'project' }],
  steps: [{ id: 'create-post', export: 'createPostStep', kind: 'step', text: 'step create-post', file: 'apps/backend/src/workflows/steps/create-post.ts', line: 1, origin: 'project' }],
  routes: [{ id: 'GET /store/custom', kind: 'route', method: 'GET', path: '/store/custom', text: 'project API route', file: 'apps/backend/src/api/store/custom/route.ts', line: 1, origin: 'project' }],
  modules: [{ id: 'blog', module: 'blog', kind: 'module', text: 'module blog', file: 'apps/backend/src/modules/blog/index.ts', line: 1, origin: 'project' }],
  subscribers: [{ id: 'apps/backend/src/subscribers/product-created.ts', subscriberId: 'product-created-handler', kind: 'subscriber', text: 'sub', file: 'apps/backend/src/subscribers/product-created.ts', line: 1, origin: 'project' }],
  events: [{ id: 'product.created', kind: 'event', text: 'event', file: 'x.js', line: 1, origin: 'core' }],
};

function note(root, slug, { title = 'T', kind = 'gotcha', surface = 'anchored', anchors = '', updated = '2026-11-01', extra = '' } = {}) {
  write(path.join(root, '.medusa-ai', 'notes', `${slug}.md`), `---\ntitle: ${title}\nkind: ${kind}\nsurface: ${surface}\nanchors: [${anchors}]\nupdated: ${updated}\n${extra}---\nbody text\n`);
}

async function fixture() {
  const p = makeProject();
  await stampShards(p.project, REC);
  write(path.join(p.backend, 'node_modules/@medusajs/medusa/package.json'), '{"name":"@medusajs/medusa","version":"2.23.0"}'); // build records it in the manifest
  write(path.join(p.root, 'apps/backend/src/api/store/custom/route.ts'), '// r');
  return p;
}
const buildNotes = (project) => build(project, { shards: ['notes'] });
const cli = async (cwd, ...argv) => { const io = captureIo(cwd); const code = await main(argv, io); return { code, out: io.out(), err: io.err() }; };

test('semver: operators, ^ ~ x, OR, hyphen, invalid', () => {
  const ok = [['2.23.0', '>=2.0'], ['2.23.0', '^2.10'], ['2.23.0', '~2.23'], ['2.23.0', '2.x'], ['2.23.0', '<2.0 || >=2.20'], ['2.23.0', '>=2.0,<3'], ['0.2.5', '^0.2.3'], ['2.5.0', '1.0 - 2.5'], ['2.23.0', '*']];
  const no = [['2.23.0', '^3'], ['2.24.0', '~2.23'], ['2.23.0', '>=2.0 <2.20'], ['0.3.0', '^0.2.3'], ['2.5.0', '>2'], ['2.23.1', '2.23.0']];
  for (const [v, r] of ok) assert.equal(satisfies(v, r), true, `${v} ${r}`);
  for (const [v, r] of no) assert.equal(satisfies(v, r), false, `${v} ${r}`);
  assert.throws(() => parseRange('>>>'));
  assert.equal(satisfies(null, '>=2'), false);
});

test('parse: flow and block anchors, rejections, secret heuristics', () => {
  assert.deepEqual(notes.splitFrontmatter('---\ntitle: x\nanchors:\n  - workflow:a\n  - path:src/**/E*.ts\n---\nb').meta.anchors, ['workflow:a', 'path:src/**/E*.ts']);
  assert.deepEqual(notes.splitFrontmatter("---\nanchors: [step:a, 'path:x, y']\n---\n").meta.anchors, ['step:a', 'path:x, y']);
  const head = '---\ntitle: t\nkind: gotcha\nsurface: always\n';
  const bad = {
    'no frontmatter': 'just text',
    'unknown kind': '---\ntitle: t\nkind: rant\nsurface: always\n---\n',
    'anchored needs anchors': '---\ntitle: t\nkind: gotcha\nsurface: anchored\n---\n',
    'bad anchor': '---\ntitle: t\nkind: gotcha\nsurface: anchored\nanchors: [thing:x]\n---\n',
    secret: `${head}---\npassword=hunter2\n`,
    'prose secret': `${head}---\nthe admin password is hunter2\n`,
    'bad range': `${head}medusa: '>>>'\n---\n`,
  };
  for (const [name, text] of Object.entries(bad)) assert.throws(() => notes.parseNote('s', text), notes.NoteError, name);
  notes.parseNote('s', `${head}---\nclear the cookie first\n`);
  const rx = notes.globRegex('apps/backend/src/**/Export*.ts');
  assert.ok(rx.test('apps/backend/src/a/b/ExportFoo.ts') && rx.test('apps/backend/src/ExportFoo.ts') && !rx.test('apps/other/ExportFoo.ts'));
});

test('build + notes command: demotion, lint, search, json, version gating, no cap bleed into search', async () => {
  const { root, project, backend } = await fixture();
  note(root, 'live', { title: 'Live one', anchors: 'workflow:createBlogWorkflow' });
  note(root, 'dead', { title: 'Dead one', anchors: 'workflow:gone, step:nope' });
  note(root, 'env', { title: 'Env fact', kind: 'recipe', surface: 'always', updated: '2026-10-01' });
  note(root, 'broken', { kind: 'nonsense' });
  note(root, 'v3', { title: 'Three only', surface: 'always', extra: "medusa: '>=3.0'\n" });
  note(root, 'rng', { title: 'Two series', surface: 'always', updated: '2026-09-01', extra: "medusa: '^2.20'\n" });
  const res = await buildNotes(project);
  assert.deepEqual(res.errors, {});
  let r = await cli(backend, 'notes', '--always');
  assert.equal(r.code, 0);
  const lines = r.out.trim().split('\n');
  assert.deepEqual(lines.map((l) => l.split(/\s+/)[0]), ['dead', 'env', 'rng']);
  assert.match(lines[0], /possibly stale/);
  assert.ok(!r.out.includes('three only') && !r.out.includes('v3'));
  r = await cli(backend, 'notes', '--always', '--all');
  assert.match(r.out, /inactive medusa >=3\.0/);
  r = await cli(backend, 'notes', '--lint');
  assert.equal(r.code, 1);
  assert.match(r.out, /broken: unknown kind/);
  assert.deepEqual(JSON.parse((await cli(backend, 'notes', '--anchored', '--json')).out).notes.map((n) => n.id), ['live']);
  assert.equal((await cli(backend, 'notes', 'zzzz')).code, 1);
  assert.match((await cli(backend, 'notes', 'env')).out, /^env /);
  assert.doesNotMatch((await cli(backend, 'search', 'env')).out, /Env fact/);
});

test('anchors resolve across shards; hits carry note lines once, capped, json adds notes', async () => {
  const { root, project, backend } = await fixture();
  note(root, 'wf', { title: 'WF', anchors: 'workflow:create-blog' });
  note(root, 'st', { title: 'ST', anchors: 'step:createPostStep' });
  note(root, 'rt', { title: 'RT', anchors: 'route:GET /store/custom' });
  note(root, 'rt2', { title: 'RT2', anchors: 'route:/store/custom' });
  note(root, 'md', { title: 'MD', anchors: 'module:blog' });
  note(root, 'sb', { title: 'SB', anchors: 'subscriber:product-created' });
  note(root, 'ev', { title: 'EV', anchors: 'event:product.created' });
  note(root, 'pa', { title: 'PA', anchors: 'path:apps/backend/src/api/store/**' });
  await buildNotes(project);
  const rec = notes.load(project.outDir);
  assert.equal(rec.length, 8);
  assert.ok(rec.every((n) => n.surface === 'anchored' && !n.possibly_stale), JSON.stringify(rec.map((n) => [n.id, n.surface])));
  let r = await cli(backend, 'workflow', 'createBlog');
  assert.equal(r.out.match(/note: wf - WF/g).length, 1);
  assert.doesNotMatch(r.out, /note: st/);
  r = await cli(backend, 'route', '/store/custom');
  assert.match(r.out, /note: rt - RT/);
  assert.match(r.out, /note: rt2 - RT2/);
  assert.match(r.out, /note: pa - PA/);
  r = await cli(backend, 'search', 'blog');
  assert.match(r.out, /note: md - MD/);
  const j = JSON.parse((await cli(backend, 'step', 'create-post', '--json')).out.trim().split('\n')[0]);
  assert.deepEqual(j.notes.map((n) => n.slug), ['st']);
  assert.match((await cli(backend, 'subscriber', 'product-created')).out, /note: sb - SB/);
  assert.match((await cli(backend, 'event', 'product.created')).out, /note: ev - EV/);
  // cap: 5 notes max per output even when more match
  for (let i = 0; i < 7; i++) note(root, `extra${i}`, { title: `X${i}`, anchors: 'path:apps/backend/src/api/**' });
  await buildNotes(project);
  r = await cli(backend, 'route', '/store/custom');
  assert.equal((r.out.match(/note: /g) || []).length, 5);
  assert.deepEqual(notes.anchoredForPath(notes.load(project.outDir), 'apps/backend/src/api/store/custom/route.ts', '2.23.0').map((n) => n.id).includes('pa'), true);
});

test('shard staleness follows note edits; notes-only build needs no TypeScript', async () => {
  const { root, project } = await fixture();
  await buildNotes(project);
  assert.equal(shardStatus(project, ['notes']).notes.state, 'fresh');
  note(root, 'newer', { surface: 'always' });
  assert.equal(shardStatus(project, ['notes']).notes.state, 'stale');
  assert.deepEqual(shardStatus(project, ['notes']).notes.reasons, ['notes']);
  await buildNotes(project);
  assert.equal(shardStatus(project, ['notes']).notes.state, 'fresh');
});

test('empty notes dir builds an empty shard; command exits 1', async () => {
  const { project, backend } = await fixture();
  assert.deepEqual((await buildNotes(project)).built, { notes: 0 });
  const r = await cli(backend, 'notes', '--always');
  assert.equal(r.code, 1);
  assert.equal(r.out, 'no notes\n');
});

// ---------- hooks ----------
function hook(name, payload, env = {}) {
  const r = spawnSync('node', [path.join(ROOT, 'hooks', `${name}.mjs`)], {
    input: JSON.stringify(payload), encoding: 'utf8',
    env: { ...process.env, HOME, AAXIS_MEDUSA_ENFORCE: '', ...env },
  });
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
}
const memDir = (root) => memory.memoryDirs([root])[0];
const mem = (root, name, text) => write(path.join(memDir(root), name), text);
let sn = 0;

test('SessionStart: always notes newest first with cap and overflow line, build hint, migrate prompt', async () => {
  const { root, project, backend } = await fixture();
  for (let i = 0; i < 41; i++) note(root, `n${String(i).padStart(2, '0')}`, { title: `title ${i}`, surface: 'always', updated: `2026-10-${String(i % 28 + 1).padStart(2, '0')}` });
  const start = () => hook('sessionstart', { cwd: backend, session_id: `ss${++sn}` });
  const ctx = start().additionalContext; // the stale notes shard refreshes itself at session start
  assert.doesNotMatch(ctx, /not indexed/);
  assert.equal(shardStatus(project, ['notes']).notes.state, 'fresh');
  const bullets = ctx.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(bullets.length, 40);
  assert.match(ctx, /1 more always-tier notes not shown \(cap 40\)/);
  assert.match(bullets[0], /^- n(?:27|\d\d): title/);
  mem(root, 'a.md', '---\nname: a\n---\nproject fact\n');
  mem(root, 'g.md', '---\nname: g\nscope: global\n---\nprefs\n');
  assert.match(start().additionalContext, /1 project memories are not migrated: run \/aaxis-medusa:notes-migrate/);
});

test('SessionStart: silent for notes outside a Medusa project; project line unchanged without notes', async () => {
  const { backend } = await fixture();
  assert.equal(hook('sessionstart', { cwd: tmpdir('nomedusa-') }), null);
  const ctx = hook('sessionstart', { cwd: backend, session_id: `ss${++sn}` }).additionalContext;
  assert.doesNotMatch(ctx, /\[notes\]/);
});

test('pretooluse_notes: path-anchored titles once per file per session', async () => {
  const { root, project, backend } = await fixture();
  note(root, 'api', { title: 'Careful here', anchors: 'path:apps/backend/src/api/**/*.ts' });
  note(root, 'other', { title: 'Elsewhere', anchors: 'path:apps/backend/src/zed/**' });
  const file = path.join(backend, 'src/api/store/custom/route.ts');
  const read = (sid, f = file) => hook('pretooluse_notes', { session_id: sid, cwd: backend, tool_name: 'Read', tool_input: { file_path: f } });
  assert.match(read('hn1').additionalContext, /project notes not indexed; build/);
  assert.equal(read('hn1', path.join(backend, 'src/api/x.ts')), null, 'hint only once per session');
  await buildNotes(project);
  const first = read('hn2');
  assert.match(first.additionalContext, /api - Careful here/);
  assert.doesNotMatch(first.additionalContext, /Elsewhere/);
  assert.equal(read('hn2'), null);
  assert.match(read('hn3').additionalContext, /api - Careful here/);
  assert.equal(read('hn4', path.join(backend, 'src/other/y.ts')), null);
});

test('pretooluse_memory: denies project memory, names the slug, allows global/other paths, index rules, ENFORCE=0 advises', async () => {
  const { root, backend } = await fixture();
  const dir = memDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const w = (name, ti, tool = 'Write', env) => hook('pretooluse_memory', { tool_name: tool, cwd: backend, tool_input: { file_path: path.join(dir, name), ...ti } }, env);
  const denied = (o) => o && o.permissionDecision === 'deny';
  const out = w('Feedback_Foo_Bar.md', { content: '---\nname: x\ntype: project\n---\nfact' });
  assert.ok(denied(out));
  assert.match(out.permissionDecisionReason, /\.medusa-ai\/notes\/feedback-foo-bar\.md/);
  assert.ok(!denied(w('g.md', { content: '---\nname: g\nscope: global\n---\nx' })));
  assert.equal(hook('pretooluse_memory', { tool_name: 'Write', cwd: backend, tool_input: { file_path: path.join(root, 'notes.md'), content: 'x' } }), null);
  mem(root, 'g.md', '---\nscope: global\n---\nx');
  mem(root, 'p.md', '---\nname: p\n---\nx');
  assert.ok(!denied(w('g.md', { old_string: 'x', new_string: 'y' }, 'Edit')));
  assert.ok(denied(w('p.md', { old_string: 'x', new_string: 'y' }, 'Edit')));
  assert.ok(!denied(w('MEMORY.md', { content: '- [g](g.md) - pref\n' })));
  assert.ok(denied(w('MEMORY.md', { content: '- [g](g.md)\n- [p](p.md)\n' })));
  const adv = w('x.md', { content: 'fact' }, 'Write', { AAXIS_MEDUSA_ENFORCE: '0' });
  assert.ok(!denied(adv));
  assert.match(adv.additionalContext, /advisory/);
  const other = memory.memoryDirs(['/somewhere/else'])[0];
  assert.equal(hook('pretooluse_memory', { tool_name: 'Write', cwd: backend, tool_input: { file_path: path.join(other, 'x.md'), content: 'fact' } }), null);
  const bad = spawnSync('node', [path.join(ROOT, 'hooks', 'pretooluse_memory.mjs')], { input: '{broken', encoding: 'utf8', env: { ...process.env, HOME } });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, '');
});

test('memory slug matches Claude Code naming', () => {
  assert.equal(memory.slugifyPath('/opt/projects/hites'), '-opt-projects-hites');
  assert.equal(memory.memoryDirs(['/a/b.c'], '/h')[0], '/h/.claude/projects/-a-b-c/memory');
});

// ---------- migration ----------
test('memory inventory/apply: classify, backup, index rewrite, globals, idempotent, secrets kept', async () => {
  const { root, project, backend } = await fixture();
  const dir = memDir(root);
  mem(root, 'a.md', '---\nname: a\ndescription: d\nmetadata:\n  type: project\n---\nfact a\n');
  mem(root, 'b.md', '---\nname: b\n---\nstale\n');
  mem(root, 'c.md', '---\nname: c\n---\nprefers x\n');
  mem(root, 'MEMORY.md', '# idx\n- [a](a.md) - a\n- [b](b.md) - b\n- [c](c.md) - c\n');
  let r = await cli(backend, 'memory', 'inventory');
  assert.ok(r.out.trim().split('\n').length <= 10);
  const table = fs.readFileSync(path.join(root, '.medusa-ai/notes/migrate/inventory.md'), 'utf8');
  assert.equal(table.match(/\.md \|/g).length, 3);
  assert.equal(fs.readFileSync(path.join(root, '.medusa-ai/notes/migrate/.gitignore'), 'utf8'), '*\n');
  const planFile = path.join(HOME, 'plan.json');
  const plan = { items: [
    { file: 'a.md', action: 'note', slug: 'fact-a', title: 'Fact A', kind: 'gotcha', surface: 'anchored', anchors: ['path:apps/**'], body: 'fact a', suggest: 'generalize' },
    { file: 'b.md', action: 'delete' }, { file: 'c.md', action: 'global' }] };
  fs.writeFileSync(planFile, JSON.stringify(plan));
  r = await cli(backend, 'memory', 'apply', '--plan', planFile, '--no-build');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /notes written 1, memories deleted 2, marked global 1/);
  assert.match(r.out, /suggest: a\.md: generalize/);
  assert.ok(fs.existsSync(path.join(root, '.medusa-ai/notes/fact-a.md')));
  assert.equal(fs.readFileSync(path.join(root, '.medusa-ai/notes/.gitignore'), 'utf8'), '*\n');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['MEMORY.md', 'c.md']);
  assert.equal(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8'), '# idx\n- [c](c.md) - c\n');
  assert.match(fs.readFileSync(path.join(dir, 'c.md'), 'utf8'), /scope: global/);
  const backups = fs.readdirSync(path.join(HOME, '.claude', 'backups'));
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^memory-\d{14}-\d+\.tgz$/, 'no stray dot in the stamp');
  const tar = zlib.gunzipSync(fs.readFileSync(path.join(HOME, '.claude', 'backups', backups[0]))).toString('latin1');
  for (const n of ['a.md', 'b.md', 'c.md', 'MEMORY.md']) assert.ok(tar.includes(n), n);
  assert.equal((await cli(backend, 'memory', 'inventory')).out.trim(), 'nothing to migrate');
  r = await cli(backend, 'memory', 'apply', '--plan', planFile, '--no-build');
  assert.match(r.out, /notes written 0, memories deleted 0, marked global 0/);
  assert.equal(fs.readdirSync(path.join(HOME, '.claude', 'backups')).length, 1, 'idle rerun makes no backup');
  // the applied note is a valid, indexable note
  await buildNotes(project);
  assert.deepEqual(notes.load(project.outDir).map((n) => [n.id, n.surface]), [['fact-a', 'anchored']]);
});

test('memory apply: secret notes are refused and the memory kept; bad plan input exits 2', async () => {
  const { root, backend } = await fixture();
  mem(root, 's.md', '---\nname: s\n---\npassword=hunter2\n');
  mem(root, 't.md', '---\nname: t\n---\nthe admin password is hunter2\n');
  const item = (file, body) => ({ file, action: 'note', slug: file[0], title: 'S', kind: 'gotcha', surface: 'always', body });
  const planFile = path.join(HOME, 'plan2.json');
  fs.writeFileSync(planFile, JSON.stringify({ items: [item('s.md', 'password=hunter2'), item('t.md', 'the admin password is hunter2'), { file: 'x.md', action: 'bogus' }] }));
  const r = await cli(backend, 'memory', 'apply', '--plan', planFile, '--no-build');
  assert.equal(r.code, 1);
  assert.match(r.out, /secret/);
  assert.ok(fs.existsSync(path.join(memDir(root), 's.md')) && fs.existsSync(path.join(memDir(root), 't.md')));
  assert.ok(!fs.existsSync(path.join(root, '.medusa-ai/notes/s.md')));
  assert.equal((await cli(backend, 'memory', 'apply')).code, 2);
  assert.equal((await cli(backend, 'memory', 'apply', '--plan', '/nonexistent.json')).code, 2);
});

test('memory apply builds the notes shard', async () => {
  const { root, backend } = await fixture();
  mem(root, 'a.md', '---\nname: a\n---\nfact\n');
  const planFile = path.join(HOME, 'plan3.json');
  fs.writeFileSync(planFile, JSON.stringify({ items: [{ file: 'a.md', action: 'note', slug: 'fact-a', title: 'Fact A', kind: 'gotcha', surface: 'always', body: 'fact' }] }));
  const r = await cli(backend, 'memory', 'apply', '--plan', planFile);
  assert.match(r.out, /notes shard rebuilt/);
  assert.ok(fs.existsSync(path.join(root, '.medusa-ai/atlas/notes.jsonl')));
});

test('setup: --status has a memory area, normal setup adds the notes .gitignore', async () => {
  const dir = tmpdir('notes-setup-');
  write(path.join(dir, 'package.json'), '{"workspaces":["apps/*"]}');
  write(path.join(dir, 'apps/backend/medusa-config.ts'), 'export default {}');
  fs.mkdirSync(path.join(dir, '.git'));
  const run = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'setup.mjs'), '--project', dir, ...a], { encoding: 'utf8', env: { ...process.env, HOME } });
  let r = run('--status');
  assert.match(r.stdout, /^memory\s+ok$/m);
  mem(dir, 'a.md', '---\nname: a\n---\nfact\n');
  r = run('--status', '--json');
  assert.equal(r.status, 2);
  assert.deepEqual(JSON.parse(r.stdout).memory, { value: '1 unmigrated; run /aaxis-medusa:notes-migrate', ok: false });
  r = run('--no-atlas', '--no-deps');
  assert.match(r.stdout, /create {2}\.medusa-ai\/notes\/\.gitignore/);
  assert.match(r.stdout, /! memory {2}1 unmigrated/);
  assert.equal(fs.readFileSync(path.join(dir, '.medusa-ai/notes/.gitignore'), 'utf8'), '*\n');
  assert.match(run('--no-atlas', '--no-deps').stdout, /= {1}ok {6}\.medusa-ai\/notes\/\.gitignore/);
});

test('lint: a note without kind says "missing kind", a wrong kind names it', async () => {
  const { root } = await fixture();
  write(path.join(root, '.medusa-ai', 'notes', 'nokind.md'), '---\ntitle: T\nsurface: always\n---\nbody\n');
  write(path.join(root, '.medusa-ai', 'notes', 'badkind.md'), '---\ntitle: T\nkind: nope\nsurface: always\n---\nbody\n');
  const bad = Object.fromEntries(notes.lint(root));
  assert.match(bad.nokind, /^missing kind/);
  assert.doesNotMatch(bad.nokind, /undefined/);
  assert.match(bad.badkind, /unknown kind 'nope'/);
});

test('notes command and SessionStart refresh the notes shard when a note file changed', async () => {
  const { root, project, backend } = await fixture();
  note(root, 'first', { surface: 'always', title: 'First' });
  await buildNotes(project);
  note(root, 'second', { surface: 'always', title: 'Second' });
  assert.equal(shardStatus(project, ['notes']).notes.state, 'stale');
  const r = await cli(backend, 'notes', '--always');
  assert.match(r.out, /second/);
  assert.equal(shardStatus(project, ['notes']).notes.state, 'fresh');
  note(root, 'third', { surface: 'always', title: 'Third' });
  const ctx = hook('sessionstart', { cwd: backend, session_id: `rf${++sn}` }).additionalContext;
  assert.match(ctx, /- third: Third/);
  assert.equal(shardStatus(project, ['notes']).notes.state, 'fresh');
});

test('memory apply: a plan item that cannot be applied makes no backup on rerun', async () => {
  const { root, backend } = await fixture();
  mem(root, 'x.md', '---\nname: x\n---\nfact\n');
  write(path.join(root, '.medusa-ai/notes/same-slug.md'), '---\ntitle: Other\nkind: gotcha\nsurface: always\n---\nother\n');
  const planFile = path.join(HOME, 'plan-conflict.json');
  fs.writeFileSync(planFile, JSON.stringify({ items: [{ file: 'x.md', action: 'note', slug: 'same-slug', title: 'T', kind: 'gotcha', surface: 'always', body: 'b' }] }));
  const before = fs.existsSync(path.join(HOME, '.claude', 'backups')) ? fs.readdirSync(path.join(HOME, '.claude', 'backups')).length : 0;
  for (let i = 0; i < 2; i++) {
    const r = await cli(backend, 'memory', 'apply', '--plan', planFile, '--no-build');
    assert.equal(r.code, 1);
  }
  const after = fs.existsSync(path.join(HOME, '.claude', 'backups')) ? fs.readdirSync(path.join(HOME, '.claude', 'backups')).length : 0;
  assert.equal(after, before, 'nothing would change, so nothing is backed up');
});
