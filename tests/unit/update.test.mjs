import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as U from '../../hooks/sessionstart_update.mjs';
import { tmpdir, write } from './_atlas-helpers.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks', 'sessionstart_update.mjs');
const manifest = (root, v) => write(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'aaxis-medusa', version: v }));
const NOW = 1_800_000_000;

/** Isolated HOME with a marketplace clone at version `clone`; installed plugin copy at `installed`. */
function env({ installed = '0.2.0', clone = '0.2.0', cache = null } = {}) {
  const home = tmpdir('upd-home-');
  const root = tmpdir('upd-root-');
  process.env.HOME = home;
  manifest(root, installed);
  if (clone) manifest(path.join(home, '.claude', 'plugins', 'marketplaces', 'aaxis-medusa-marketplace'), clone);
  if (cache) write(U.cachePath(), JSON.stringify(cache));
  return { home, root };
}
const decide = (e, payload = { source: 'startup' }, spawned = []) => U.decide(payload, { root: e.root, now: NOW, spawnFn: () => spawned.push(1) });

test('version parsing and comparison', () => {
  assert.deepEqual(U.parse('v1.2.3-beta+x'), [1, 2, 3]);
  assert.equal(U.parse('nope'), null);
  assert.ok(U.newer('0.10.0', '0.9.9'));
  assert.ok(!U.newer('0.1.0', '0.1.0'));
  assert.ok(!U.newer('x', '0.1.0'));
});

test('newer marketplace clone: one systemMessage line with the upgrade commands for aaxis-medusa-marketplace', () => {
  const e = env({ installed: '0.2.0', clone: '0.3.0' });
  const out = decide(e);
  assert.equal(out.systemMessage, '[aaxis-medusa] version 0.3.0 is available (installed 0.2.0). Upgrade: `claude plugin marketplace update aaxis-medusa-marketplace && claude plugin update aaxis-medusa@aaxis-medusa-marketplace`, or git pull in your checkout.');
  assert.equal(out.systemMessage.split('\n').length, 1);
  assert.ok(!('hookSpecificOutput' in out), 'nothing enters the model context');
});

test('known_marketplaces.json installLocation is honoured; highest of clone and cache wins', () => {
  const e = env({ clone: null, cache: { checked_at: NOW, ok: true, latest: '0.5.0' } });
  const loc = path.join(e.home, 'elsewhere');
  manifest(loc, '0.4.0');
  write(path.join(e.home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({ 'aaxis-medusa-marketplace': { installLocation: loc } }));
  assert.match(decide(e).systemMessage, /version 0.5.0 is available/);
});

test('silent when up to date, on compact, with the opt-out variable, or without a marketplace clone', () => {
  assert.equal(decide(env()), null);
  assert.equal(decide(env({ clone: '0.9.0' }), { source: 'compact' }), null);
  assert.equal(decide(env({ clone: null })), null);
  const e = env({ clone: '0.9.0' });
  process.env.AAXIS_MEDUSA_NO_UPDATE_CHECK = '1';
  try { assert.equal(decide(e), null); } finally { delete process.env.AAXIS_MEDUSA_NO_UPDATE_CHECK; }
});

test('refresher is spawned only when the cache is stale (24h ok, 1h after failure), a clone exists and no fresh lock', () => {
  const spawnedWith = (cache, lock = false) => {
    const e = env({ cache });
    if (lock) { write(U.lockPath(), ''); fs.utimesSync(U.lockPath(), NOW, NOW); }
    const s = []; decide(e, { source: 'startup' }, s); return s.length;
  };
  assert.equal(spawnedWith(null), 1);
  assert.equal(spawnedWith({ checked_at: NOW - 3600, ok: true, latest: '0.2.0' }), 0);
  assert.equal(spawnedWith({ checked_at: NOW - 24 * 3600 - 1, ok: true }), 1);
  assert.equal(spawnedWith({ checked_at: NOW - 600, ok: false }), 0);
  assert.equal(spawnedWith({ checked_at: NOW - 3601, ok: false }), 1);
  assert.equal(spawnedWith(null, true), 0, 'a fresh lock means a refresher is already running');
  const e = env({ clone: null });
  const s = []; decide(e, {}, s); assert.equal(s.length, 0, 'no clone, nothing to fetch');
});

test('refresh: success writes the cache atomically and releases the lock; failure keeps the last latest and backs off', () => {
  env({ cache: { checked_at: NOW - 99999, ok: true, latest: '0.2.5' } });
  U.refresh(NOW, () => '0.4.0');
  assert.deepEqual(JSON.parse(fs.readFileSync(U.cachePath(), 'utf8')), { checked_at: NOW, ok: true, latest: '0.4.0' });
  assert.ok(!fs.existsSync(U.lockPath()));
  assert.deepEqual(fs.readdirSync(path.dirname(U.cachePath())).filter((n) => n.startsWith('.aaxis-medusa-update-check.')), [], 'no temp file left');
  U.refresh(NOW + 1, () => { throw new Error('offline'); });
  assert.deepEqual(JSON.parse(fs.readFileSync(U.cachePath(), 'utf8')), { checked_at: NOW + 1, ok: false, latest: '0.4.0' });
  U.refresh(NOW + 2, () => 'garbage');
  assert.equal(JSON.parse(fs.readFileSync(U.cachePath(), 'utf8')).ok, false);
  assert.ok(!fs.existsSync(U.lockPath()));
});

test('refresh: skipped without a clone or while another refresher holds a fresh lock; a stale lock is taken over', () => {
  env({ clone: null });
  let called = 0;
  U.refresh(NOW, () => { called++; return '1.0.0'; });
  assert.equal(called, 0);
  env();
  write(U.lockPath(), '');
  U.refresh(Date.now() / 1000, () => { called++; return '1.0.0'; });
  assert.equal(called, 0);
  U.refresh(Date.now() / 1000 + 1000, () => { called++; return '1.0.0'; });
  assert.equal(called, 1);
});

test('remoteVersion fetches origin HEAD at depth 1 into a throwaway repo and leaves the clone untouched', () => {
  const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  const origin = tmpdir('origin-');
  git(origin, 'init', '-q', '-b', 'main');
  manifest(origin, '0.7.0');
  git(origin, 'add', '.'); git(origin, 'commit', '-q', '-m', 'v');
  const clone = tmpdir('clone-');
  git(clone, 'init', '-q'); git(clone, 'remote', 'add', 'origin', origin);
  assert.equal(U.remoteVersion(clone, Date.now() + 20000), '0.7.0');
  assert.deepEqual(fs.readdirSync(clone), ['.git']);
});

test('hook CLI: prints the notice JSON, never blocks (garbage stdin, no HOME clone)', () => {
  const e = env({ installed: '0.2.0', clone: '0.3.0' });
  const r = spawnSync('node', [HOOK], { input: JSON.stringify({ source: 'startup' }), encoding: 'utf8', env: { ...process.env, HOME: e.home } });
  assert.equal(r.status, 0);
  // the CLI reads the installed version from its own plugin.json: only assert the shape
  if (r.stdout) assert.match(JSON.parse(r.stdout).systemMessage, /^\[aaxis-medusa\]/);
  const bad = spawnSync('node', [HOOK], { input: 'not json', encoding: 'utf8', env: { ...process.env, HOME: e.home } });
  assert.deepEqual([bad.status, bad.stdout], [0, '']);
});

test('sessionstart dispatcher merges the project context with the update notice (startup) and skips it on compact', () => {
  const ws = tmpdir('ws-');
  write(path.join(ws, 'medusa-config.ts'), 'export default {}');
  write(path.join(ws, 'package-lock.json'), '{}');
  const home = tmpdir('disp-home-');
  const hook = (source) => {
    const r = spawnSync('node', [path.join(path.dirname(HOOK), 'sessionstart.mjs')], { input: JSON.stringify({ cwd: ws, session_id: 'd' + source, source }), encoding: 'utf8', env: { ...process.env, HOME: home } });
    return JSON.parse(r.stdout);
  };
  // a clone newer than the real installed version (this repo's plugin.json) triggers the notice
  write(path.join(home, '.claude/plugins/marketplaces/aaxis-medusa-marketplace/.claude-plugin/plugin.json'), JSON.stringify({ version: '99.0.0' }));
  const start = hook('startup');
  assert.match(start.hookSpecificOutput.additionalContext, /^\[aaxis-medusa\] Medusa v2 project\./);
  assert.match(start.systemMessage, /version 99\.0\.0 is available/);
  assert.equal(hook('compact').systemMessage, undefined);
});
