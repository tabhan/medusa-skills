import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../../atlas/cli.mjs';
import * as V from '../../atlas/versioning.mjs';
import { makeProject, captureIo, tmpdir, write } from './_atlas-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const run = async (cwd, ...argv) => { const io = captureIo(cwd); const code = await main(argv, io); return { code, out: io.out(), err: io.err() }; };
const setVersion = (backend, v, pkg = '@medusajs/medusa') => write(path.join(backend, 'node_modules', ...pkg.split('/'), 'package.json'), JSON.stringify({ name: pkg, version: v }));

function guidance() {
  const dir = tmpdir('guidance-');
  write(path.join(dir, 'skills/solutions/refs/old.md'), '---\ntopic: old-flow\nmedusa: "<2.20"\n---\n# Old flow\ntext\n');
  write(path.join(dir, 'skills/solutions/refs/new.md'), '---\ntopic: new-flow\nmedusa: ">=2.20"\n---\n# New flow\ntext\n');
  write(path.join(dir, 'skills/solutions/refs/mixed.md'), '# Mixed\n\nintro\n\n<!-- medusa: ">=2.21" topic: shiny -->\nShiny only text\n<!-- /medusa -->\n\n| Thing | Medusa | Note |\n|---|---|---|\n| a | `<2.21` | legacy |\n| b | `>=2.21` | modern |\n| c |  | always |\n');
  write(path.join(dir, 'docs/skipped.md'), '---\nmedusa: "<1"\n---\n');
  return dir;
}

test('ranges: default >=2.0.0, unknown version keeps only version-neutral units active', () => {
  assert.equal(V.status(null, '2.23.0'), 'active');
  assert.equal(V.status('<2.20', '2.23.0'), 'inactive');
  assert.equal(V.status('^2.10 || ^3.0', '3.1.0'), 'active');
  assert.equal(V.status(null, null), 'active');
  assert.equal(V.status('>=2.0.0', null), 'active');
  assert.equal(V.status('>=2.21', null), 'inactive');
  assert.equal(V.status('<2.20', null), 'inactive');
  assert.throws(() => V.status('>>x', '2.23.0'));
});

test('scan: file frontmatter, sections and table rows with a Medusa column; docs/ skipped; inactive file deactivates its parts', () => {
  const dir = guidance();
  const at = (v) => V.resolve(dir, v).map((x) => `${x.status}:${path.relative(dir, x.unit.path)}:${x.unit.kind}:${x.unit.start}`);
  const hi = at('2.23.0');
  assert.ok(hi.includes('active:skills/solutions/refs/new.md:file:1'));
  assert.ok(hi.includes('inactive:skills/solutions/refs/old.md:file:1'));
  assert.ok(hi.includes('active:skills/solutions/refs/mixed.md:section:5'));
  assert.ok(hi.includes('inactive:skills/solutions/refs/mixed.md:row:11'));
  assert.ok(hi.includes('active:skills/solutions/refs/mixed.md:row:12'));
  assert.ok(!hi.some((x) => x.includes('skipped')), 'docs/ is not guidance');
  const lo = at('2.19.0');
  assert.ok(lo.includes('inactive:skills/solutions/refs/mixed.md:section:5'));
  assert.ok(lo.includes('active:skills/solutions/refs/mixed.md:row:11'));
  assert.deepEqual(V.findTopic('shiny', dir, '2.23.0').map((x) => x.status), ['active']);
  const files = V.activeFiles(dir, '2.23.0');
  assert.deepEqual(files[path.join(dir, 'skills/solutions/refs/mixed.md')], [[11, 11]]);
  assert.ok(!(path.join(dir, 'skills/solutions/refs/old.md') in files));
});

test('diff: units that activate/deactivate between two versions', () => {
  const dir = guidance();
  const rows = V.diff(dir, '2.19.0', '2.23.0');
  const keys = rows.map((r) => `${r.change}:${r.path}:${r.kind}`);
  assert.deepEqual(keys.sort(), [
    'activates:skills/solutions/refs/mixed.md:row', 'activates:skills/solutions/refs/mixed.md:section', 'activates:skills/solutions/refs/new.md:file',
    'deactivates:skills/solutions/refs/mixed.md:row', 'deactivates:skills/solutions/refs/old.md:file'].sort());
  assert.equal(V.diff(dir, '2.23.0', '2.23.0').length, 0);
  assert.match(V.formatTable(rows), /^change\s+kind\s+topic/);
  assert.equal(V.formatTable([]), 'no guidance changes between these versions');
});

test('detect: @medusajs/medusa, else @medusajs/framework; unknown without either', () => {
  const { project, backend } = makeProject();
  assert.equal(V.detect(project).version, null);
  assert.match(V.detect(project).reason, /no @medusajs\/medusa/);
  setVersion(backend, '2.22.1', '@medusajs/framework');
  assert.deepEqual([V.detect(project).version, V.detect(project).source_pkg], ['2.22.1', '@medusajs/framework']);
  setVersion(backend, '2.23.0');
  assert.deepEqual([V.detect(project).version, V.detect(project).source_pkg], ['2.23.0', '@medusajs/medusa']);
  assert.match(V.detect(project).warnings[0], /disagree on major.minor/);
});

test('CLI version: prints, --json carries index and last-session versions, exit 4 when unknown, 3 outside a project', async () => {
  const { backend, root } = makeProject();
  let r = await run(backend, 'version');
  assert.equal(r.code, 4);
  assert.match(r.err, /unknown/);
  setVersion(backend, '2.23.0');
  r = await run(backend, 'version');
  assert.deepEqual([r.code, r.out], [0, '2.23.0\n']);
  write(path.join(root, '.medusa-ai/version-announced.json'), '{"version":"2.20.0"}');
  r = await run(backend, 'version', '--json');
  const j = JSON.parse(r.out);
  assert.deepEqual([j.version, j.source_pkg, j.last_session_version, j.index_version], ['2.23.0', '@medusajs/medusa', '2.20.0', null]);
  assert.equal((await run(tmpdir(), 'version')).code, 3);
});

test('CLI version diff: explicit from/to needs no project; default compares with the last session, then the index', async () => {
  const dir = guidance();
  let r = await run(tmpdir(), 'version', 'diff', '--from', '2.19.0', '--to', '2.23.0', '--root', dir, '--json');
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.out).changes.length, 5);
  const { backend, root } = makeProject();
  setVersion(backend, '2.23.0');
  r = await run(backend, 'version', 'diff', '--root', dir);
  assert.equal(r.code, 4, 'no earlier version recorded');
  write(path.join(root, '.medusa-ai/atlas/manifest.json'), JSON.stringify({ schema: 1, medusa_version: '2.19.0', shards: {} }));
  r = await run(backend, 'version', 'diff', '--root', dir);
  assert.match(r.out, /^medusa 2\.19\.0 -> 2\.23\.0 \(from atlas index\)\nchange/);
  write(path.join(root, '.medusa-ai/version-announced.json'), '{"version":"2.23.0"}');
  r = await run(backend, 'version', 'diff', '--root', dir);
  assert.match(r.out, /\(from last session\)\nno guidance changes/);
  r = await run(backend, 'version', 'diff', '--root', dir, '--since', 'index');
  assert.match(r.out, /from atlas index/);
});

test('CLI version applies: lists solutions refs, skill-extension rules and notes; path/topic mode exits 1 for out-of-range', async () => {
  const { backend, root } = makeProject();
  setVersion(backend, '2.23.0');
  write(path.join(root, '.medusa-ai/notes/old-gotcha.md'), '---\ntitle: Old\nkind: gotcha\nsurface: always\nmedusa: "<2.20"\n---\nbody\n');
  write(path.join(root, '.medusa-ai/notes/any.md'), '---\ntitle: Any\nkind: gotcha\nsurface: always\n---\nbody\n');
  write(path.join(root, '.claude/skill-extensions/role-dev.md'), '# rules\n\n<!-- medusa: "<2.0" -->\nold\n<!-- /medusa -->\n');
  let r = await run(backend, 'version', 'applies');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^Medusa 2\.23\.0\n/);
  assert.match(r.out, /solutions refs:\n(?:.*\n)*?  active   skills\/solutions\/refs\/extend-core-flow\.md  medusa >=2\.0\.0/);
  assert.match(r.out, /skill-extension rules \(templates\):/);
  assert.match(r.out, /project skill-extensions[^\n]*:\n  active   role-dev\.md[^\n]*\n\s+inactive section lines 3-5  medusa <2\.0/);
  assert.match(r.out, /notes \(\.medusa-ai\/notes\):\n(?:.*\n)*?  inactive old-gotcha  medusa <2\.20/);
  assert.match(r.out, /active {3}any {2}medusa \(none: always\)/);
  r = await run(backend, 'version', 'applies', 'compensation', '-v');
  assert.deepEqual([r.code, /^active\s+\S*skills\/solutions\/refs\/compensation\.md/.test(r.out)], [0, true]);
  r = await run(backend, 'version', 'applies', 'no-such-topic');
  assert.equal(r.code, 2);
  const dir = guidance();
  r = await run(backend, 'version', 'applies', path.join(dir, 'skills/solutions/refs/old.md'));
  assert.equal(r.code, 1);
  assert.match(r.out, /^inactive/);
  r = await run(backend, 'version', 'applies', '--list-inactive', dir);
  assert.match(r.out, /old\.md  medusa <2\.20/);
  r = await run(backend, 'version', 'applies', '--list-active', dir, '--json');
  assert.ok(JSON.parse(r.out).files[path.join(dir, 'skills/solutions/refs/new.md')]);
});

test('CLI version applies with unknown version: advisory line, exit 4, only neutral guidance active', async () => {
  const { backend } = makeProject();
  const r = await run(backend, 'version', 'applies');
  assert.equal(r.code, 4);
  assert.match(r.err, /Medusa version unknown/);
  assert.match(r.out, /active {3}skills\/solutions\/refs\/compensation\.md/);
});

test('every shipped solutions ref carries a topic and a valid medusa range', () => {
  const refs = path.join(ROOT, 'skills/solutions/refs');
  for (const f of fs.readdirSync(refs)) {
    const [file] = V.scanFile(path.join(refs, f));
    assert.equal(file.topic, f.replace(/\.md$/, ''), f);
    assert.ok(file.range, f);
    assert.doesNotThrow(() => V.status(file.range, '2.23.0'), f);
  }
});

test('SessionStart version step: silent first time, one line when the version changed, marker only inside .medusa-ai/', () => {
  const { backend, root } = makeProject();
  setVersion(backend, '2.23.0');
  const hook = () => {
    const r = spawnSync('node', [path.join(ROOT, 'hooks', 'sessionstart_version.mjs')], { input: JSON.stringify({ cwd: backend, session_id: 's', source: 'startup' }), encoding: 'utf8', env: { ...process.env, HOME: tmpdir('home-') } });
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : null;
  };
  assert.equal(hook(), null);
  assert.ok(!fs.existsSync(path.join(root, '.medusa-ai')), 'hooks never create project files');
  fs.mkdirSync(path.join(root, '.medusa-ai'));
  assert.equal(hook(), null, 'first run only records');
  assert.equal(V.readMarker(root), '2.23.0');
  assert.equal(hook(), null, 'unchanged');
  write(path.join(root, '.medusa-ai/version-announced.json'), '{"version":"2.10.0"}');
  const line = hook();
  assert.match(line, /^\[aaxis-medusa\] Medusa version changed 2\.10\.0 -> 2\.23\.0: \d+ guidance unit\(s\) activate, \d+ deactivate/);
  assert.equal(line.split('\n').length, 1);
  assert.equal(V.readMarker(root), '2.23.0');
  assert.equal(hook(), null, 'announced once');
});
