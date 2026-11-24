import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { githubLink, decodeVLQ, decodeMappings, SrcMap, resolveSrc, resolveDist, loadMap, clearMemCache } from '../../atlas/srcmap.mjs';
import { run, rewriteStackTrace } from '../../atlas/cli-srcloc.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.resolve(here, '../fixtures/srcmap');
const MINI = path.join(FIX, 'node_modules/@medusajs/mini');
const A = path.join(MINI, 'dist/a.js');
const HITES = process.env.MEDUSA_SMOKE || '/opt/projects/hites';
const CF = path.join(HITES, 'node_modules/@medusajs/core-flows');
const haveHites = fs.existsSync(path.join(CF, 'dist/product/workflows/create-products.js.map'));
const tmpCache = () => fs.mkdtempSync(path.join(os.tmpdir(), 'srcmap-cache-'));
const NC = { cacheDir: false };

test('VLQ primitives', () => {
  assert.deepEqual(decodeVLQ('AAAA'), [0, 0, 0, 0]);
  assert.deepEqual(decodeVLQ('gB'), [16]);
  assert.deepEqual(decodeVLQ('D'), [-1]);
  assert.deepEqual(decodeVLQ('C'), [1]);
  assert.deepEqual(decodeVLQ('+/BC'), [decodeVLQ('+/B')[0], 1]); // multi-value carry; 1 after a continued value
  assert.equal(decodeVLQ('+/B')[0], 1023); // 3-digit continuation
  assert.deepEqual(decodeVLQ('2H'), [123]);
  assert.throws(() => decodeVLQ('g'));
  assert.throws(() => decodeVLQ('!'));
});

test('decodeMappings carries state across segments and lines', () => {
  const l = decodeMappings('AAAA;AACA;;AAEA,SAAS;AAEA');
  assert.equal(l.length, 5);
  assert.deepEqual(l[0], [[0, 0, 0, 0]]);
  assert.deepEqual(l[1], [[0, 1, 0, 0]]);
  assert.deepEqual(l[2], []);
  assert.deepEqual(l[3], [[0, 3, 0, 0], [9, 3, 0, 9]]);
  assert.deepEqual(l[4], [[0, 5, 0, 9]]); // srcLine (3 + 2) and srcCol (9) carried
});

test('lookup: exact, column, empty-line fallback', () => {
  const m = loadMap(path.join(MINI, 'dist/a.js.map'), NC);
  assert.equal(m.lookup(1).srcLine, 1);
  assert.equal(m.lookup(2).srcLine, 2);
  assert.equal(m.lookup(3).srcLine, 2); // empty line -> previous
  assert.equal(m.lookup(4).srcLine, 4);
  assert.equal(m.lookup(4, 12).srcLine, 4);
  assert.equal(m.lookup(5).srcLine, 6);
  assert.equal(m.lookup(99), null);
  assert.equal(m.lookup(0), null);
  const empty = new SrcMap({ sources: ['x'], lines: [[], [], [], [], [], []] });
  assert.equal(empty.lookup(6), null); // > 3 empty lines back
});

test('reverse: exact, nearest following, none', () => {
  const m = loadMap(path.join(MINI, 'dist/a.js.map'), NC);
  assert.equal(m.reverse(2), 2);
  assert.equal(m.reverse(3), 4); // src line 3 unmapped -> next mapped (4) -> gen line 4
  assert.equal(m.reverse(6), 5);
  assert.equal(m.reverse(7), null);
});

test('resolveSrc on fixture: src, on-disk flag, loc, gh', () => {
  const r = resolveSrc(A, 4, undefined, NC);
  assert.equal(r.src, 'src/a.ts:4');
  assert.equal(r.loc, 'dist/a.js:4');
  assert.equal(r.src_on_disk, false);
  assert.equal(r.gh, 'https://github.com/medusajs/medusa/blob/v1.2.3/packages/modules/mini/src/a.ts#L4');
  assert.equal(resolveSrc(A, 4, 10, NC).src, 'src/a.ts:4');
  assert.equal(resolveSrc(path.join(MINI, 'dist/sub/b.js'), 1, 1, NC).src, 'src/sub/b.ts:1');
  assert.equal(resolveSrc(path.join(MINI, 'dist/nomap.js'), 1, undefined, NC), null);
  assert.equal(resolveSrc(A, 500, undefined, NC), null);
});

test('resolveDist (reverse) on fixture', () => {
  const r = resolveDist(MINI, 'src/a.ts', 6, NC);
  assert.equal(r.loc, 'dist/a.js:5');
  assert.equal(resolveDist(MINI, 'src/sub/b.ts', 1, NC).loc, 'dist/sub/b.js:1');
  assert.equal(resolveDist(MINI, 'src/none.ts', 1, NC), null);
});

test('cache: written, hit, invalidated on mtime/size change', () => {
  const dir = tmpCache();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'srcmap-work-'));
  const mf = path.join(work, 'x.js.map');
  fs.writeFileSync(mf, '{"version":3,"sources":["../s.ts"],"mappings":"AAAA;AACA"}');
  clearMemCache();
  const m1 = loadMap(mf, { cacheDir: dir });
  assert.ok(!m1.fromCache);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  const c = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
  assert.deepEqual(c.lines, [[[0, 0, 0]], [[0, 1, 0]]]);
  assert.ok(c.mtimeMs && c.size);
  clearMemCache();
  assert.ok(loadMap(mf, { cacheDir: dir }).fromCache);
  // change content (size differs) -> re-decode and rewrite
  fs.writeFileSync(mf, '{"version":3,"sources":["../s.ts"],"mappings":"AAAA;AACA;AACA"}');
  clearMemCache();
  const m3 = loadMap(mf, { cacheDir: dir });
  assert.ok(!m3.fromCache);
  assert.equal(m3.lines.length, 3);
  // corrupted cache is ignored
  fs.writeFileSync(path.join(dir, files[0]), 'garbage');
  clearMemCache();
  assert.equal(loadMap(mf, { cacheDir: dir }).lines.length, 3);
  assert.equal(loadMap(path.join(work, 'missing.js.map'), { cacheDir: dir }), null);
});

test('srcloc CLI: forward, json, reverse, errors', async () => {
  const cap = () => { let s = ''; return { write: (x) => { s += x; }, get s() { return s; } }; };
  const go = async (argv, stdin) => {
    const stdout = cap(), stderr = cap();
    const code = await run(argv, { cwd: FIX, stdout, stderr, stdin, cacheDir: false });
    return { code, out: stdout.s, err: stderr.s };
  };
  let r = await go(['@medusajs/mini/dist/a.js:4:10']);
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), 'dist/a.js:4 -> src/a.ts:4 (not on disk) https://github.com/medusajs/medusa/blob/v1.2.3/packages/modules/mini/src/a.ts#L4');
  r = await go([A + ':5', '--json']);
  assert.deepEqual(JSON.parse(r.out), { loc: 'dist/a.js:5', src: 'src/a.ts:6', src_on_disk: false, gh: 'https://github.com/medusajs/medusa/blob/v1.2.3/packages/modules/mini/src/a.ts#L6' });
  r = await go(['--reverse', '@medusajs/mini/src/a.ts:6']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^src\/a\.ts:6 -> dist\/a\.js:5 https:\/\/github\.com/);
  assert.equal((await go([MINI + '/dist/nomap.js:1'])).code, 3); // file missing
  fs.writeFileSync(path.join(MINI, 'dist/.tmp-nomap.js'), 'x');
  try { assert.equal((await go([MINI + '/dist/.tmp-nomap.js:1'])).code, 5); } finally { fs.unlinkSync(path.join(MINI, 'dist/.tmp-nomap.js')); }
  assert.equal((await go(['--reverse', '@medusajs/mini/src/zzz.ts:1'])).code, 5);
  assert.equal((await go(['--reverse', '@medusajs/nope/src/a.ts:1'])).code, 3);
  assert.equal((await go([])).code, 3);
});

test('srcloc --stdin rewrites dist frames, leaves others', async () => {
  const trace = [
    'Error: boom',
    `    at run (${A}:4:10)`,
    `    at file://${A}:5:1`,
    '    at node:internal/process/task_queues:95:5',
    `    at nomap (${path.join(MINI, 'dist/nomap.js')}:3:3)`,
  ].join('\n');
  const out = rewriteStackTrace(trace, FIX, NC);
  const gh = (n) => `https://github.com/medusajs/medusa/blob/v1.2.3/packages/modules/mini/src/a.ts#L${n}`;
  const lines = out.split('\n');
  assert.equal(lines[0], 'Error: boom');
  assert.equal(lines[1], `    at run (${A}:4:10 [src/a.ts:4 ${gh(4)}])`);
  assert.equal(lines[2], `    at file://${A}:5:1 [src/a.ts:6 ${gh(6)}]`);
  assert.equal(lines[3], '    at node:internal/process/task_queues:95:5');
  assert.equal(lines[4], `    at nomap (${path.join(MINI, 'dist/nomap.js')}:3:3)`);
  // through the CLI with a stream
  const { Readable } = await import('node:stream');
  let s = '';
  const code = await run(['--stdin'], { cwd: FIX, stdin: Readable.from([trace]), stdout: { write: (x) => { s += x; } }, stderr: process.stderr, cacheDir: false });
  assert.equal(code, 0);
  assert.equal(s, out);
});

// --- real maps from hites (frozen literals, verified once against source-map-js) ---
const REAL = [
  ['product/workflows/create-products.js', 196, 'src/product/workflows/create-products.ts', 281, /createHook\)\("productsCreated"/],
  ['cart/workflows/add-to-cart.js', 91, 'src/cart/workflows/add-to-cart.ts', 123, /createWorkflow\)\(\{/],
  ['cart/workflows/create-carts.js', 123, 'src/cart/workflows/create-carts.ts', 195, /createWorkflow\)\(exports\.createCartWorkflowId/],
];
for (const [file, line, src, srcLine, re] of REAL) {
  test(`real map ${file}:${line}`, { skip: !haveHites && 'hites not present' }, () => {
    const abs = path.join(CF, 'dist', file);
    assert.match(fs.readFileSync(abs, 'utf8').split('\n')[line - 1], re);
    const r = resolveSrc(abs, line, undefined, { cacheDir: tmpCache() });
    assert.equal(r.src, `${src}:${srcLine}`);
    assert.equal(r.gh, `https://github.com/medusajs/medusa/blob/v2.23.0/packages/core/core-flows/${src}#L${srcLine}`);
    assert.equal(r.src_on_disk, false);
    // reverse lands on the same generated line (or an earlier line of the same statement)
    const back = resolveDist(CF, src, srcLine, NC);
    assert.ok(back.dist_line <= line && line - back.dist_line < 10, `reverse gave ${back.loc}`);
  });
}

test('cross-check vs source-map-js (test-only, skipped if absent)', { skip: !haveHites && 'hites not present' }, (t) => {
  let SMC;
  try { ({ SourceMapConsumer: SMC } = createRequire(path.join(HITES, 'package.json'))('source-map-js')); } catch { return t.skip('source-map-js not installed'); }
  const dir = path.join(CF, 'dist/product/workflows');
  let checked = 0;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js.map')).slice(0, 25)) {
    const mf = path.join(dir, f);
    const m = loadMap(mf, NC);
    const c = new SMC(JSON.parse(fs.readFileSync(mf, 'utf8')));
    m.lines.forEach((segs, i) => segs.forEach((s, k) => {
      if (k % 5) return;
      assert.equal(m.lookup(i + 1, s[0]).srcLine, c.originalPositionFor({ line: i + 1, column: s[0] }).line, `${f}:${i + 1}:${s[0]}`);
      checked++;
    }));
  }
  assert.ok(checked > 500);
});

test('githubLink: override table beats published repository.directory', () => {
  const cf = { name: '@medusajs/core-flows', version: '2.23.0', directory: 'packages/core-flows' };
  assert.equal(githubLink(cf, 'src/product/steps/create-products.ts', 5),
    'https://github.com/medusajs/medusa/blob/v2.23.0/packages/core/core-flows/src/product/steps/create-products.ts#L5');
  const other = { name: '@medusajs/foo', version: '1.0.0', directory: 'packages/foo' };
  assert.equal(githubLink(other, 'src/a.ts'), 'https://github.com/medusajs/medusa/blob/v1.0.0/packages/foo/src/a.ts');
});
