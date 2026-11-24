import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as store from '../../atlas/store.mjs';
import { acquireLock, atomicWrite, AtlasError } from '../../atlas/common.mjs';
import { tmpdir } from './_atlas-helpers.mjs';

test('writeShard/readShard roundtrip, async iterable, unicode', async () => {
  const dir = tmpdir();
  async function* gen() { yield { id: 'a', text: 'one' }; yield { id: 'product.Product↔cart.Cart', text: 'link' }; }
  assert.equal(await store.writeShard(dir, 'x', gen()), 2);
  assert.deepEqual(store.readShardAll(dir, 'x').map((r) => r.id), ['a', 'product.Product↔cart.Cart']);
  assert.deepEqual(store.listShards(dir), ['x']);
  assert.deepEqual(fs.readdirSync(dir), ['x.jsonl']);
});

test('failing generator leaves previous shard intact and no tmp file', async () => {
  const dir = tmpdir();
  await store.writeShard(dir, 'x', [{ id: 'old' }]);
  await assert.rejects(store.writeShard(dir, 'x', (function* () { yield { id: 'new' }; throw new Error('boom'); })()), /boom/);
  assert.deepEqual(store.readShardAll(dir, 'x'), [{ id: 'old' }]);
  assert.deepEqual(fs.readdirSync(dir), ['x.jsonl']);
});

test('readShard prefilter is case/dash insensitive and only a necessary condition', async () => {
  const dir = tmpdir();
  await store.writeShard(dir, 'x', [{ id: 'create-products', text: 'POST /admin/products' }, { id: 'other', text: 'nothing' }]);
  assert.equal([...store.readShard(dir, 'x', ['createProducts'])].length, 1);
  assert.equal([...store.readShard(dir, 'x', ['ADMIN', 'products'])].length, 1);
  assert.equal([...store.readShard(dir, 'x', ['zzz'])].length, 0);
});

test('missing shard -> MissingShard exit 2', () => {
  assert.throws(() => store.readShardAll(tmpdir(), 'nope'), (e) => e instanceof store.MissingShard && e.exit === 2);
});

test('manifest roundtrip, schema mismatch is ignored', () => {
  const dir = tmpdir();
  assert.equal(store.readManifest(dir), null);
  store.writeManifest(dir, { schema: 1, shards: { a: { count: 1 } } });
  assert.equal(store.readManifest(dir).shards.a.count, 1);
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{"schema":99,"shards":{}}');
  assert.equal(store.readManifest(dir), null);
  fs.writeFileSync(path.join(dir, 'manifest.json'), 'garbage');
  assert.equal(store.readManifest(dir), null);
});

test('atomicWrite replaces content and leaves no tmp', () => {
  const dir = tmpdir();
  const f = path.join(dir, 'a.txt');
  atomicWrite(f, 'one'); atomicWrite(f, 'two');
  assert.equal(fs.readFileSync(f, 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(dir), ['a.txt']);
});

test('lock: contention -> E_LOCKED exit 4; release frees it', () => {
  const lock = path.join(tmpdir(), 'sub', '.lock');
  const release = acquireLock(lock);
  assert.throws(() => acquireLock(lock), (e) => e instanceof AtlasError && e.code === 'E_LOCKED' && e.exit === 4);
  release();
  assert.equal(fs.existsSync(lock), false);
  acquireLock(lock)();
});

test('lock: dead pid and expired lock are reclaimed; corrupt lock too', () => {
  const lock = path.join(tmpdir(), '.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, time: Date.now() }));
  acquireLock(lock)();
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, time: Date.now() - 11 * 60 * 1000 }));
  acquireLock(lock)();
  fs.writeFileSync(lock, 'not json');
  acquireLock(lock)();
});
