#!/usr/bin/env node
// SessionStart (startup|resume) step: one line when a newer aaxis-medusa plugin version exists. Never updates anything.
//
// The hook itself never touches the network. Installed version: this copy's .claude-plugin/plugin.json. Latest version:
// the highest of the marketplace clone Claude Code keeps (~/.claude/plugins/marketplaces/<name>/.claude-plugin/plugin.json)
// and the cached result of the last remote check (~/.claude/aaxis-medusa-update-check.json).
// When that cache is stale (24h after a success, 1h after a failure) the hook spawns a fully detached background
// refresher (this script with --refresh) and returns at once. The refresher does a depth-1 `git fetch` of the clone's own
// origin (same URL and credentials Claude Code cloned with) into a throwaway bare repo, within a ~30s budget, and writes
// the cache atomically. A version found by the refresher is therefore announced on the next session. The repo carries no
// release tags (the version lives only in plugin.json on main), so `ls-remote --tags` cannot answer.
// Any failure is silent. A lock file keeps concurrent sessions from stacking refreshers. The marketplace clone is never
// modified. Opt out with AAXIS_MEDUSA_NO_UPDATE_CHECK=1.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.dirname(HERE);
export const MARKETPLACE = 'aaxis-medusa-marketplace';
export const PLUGIN = 'aaxis-medusa';
export const TTL = 24 * 3600;
export const RETRY = 3600; // after a failed remote check (offline, no access) wait this long before trying again
const BUDGET = 30; // refresher: total seconds for the whole fetch
const CONNECT_TIMEOUT = 10;
export const LOCK_TTL = 120; // a refresher lock older than this is stale (crashed refresher)
export const notice = (latest, installed) => `[${PLUGIN}] version ${latest} is available (installed ${installed}). Upgrade: \`claude plugin marketplace update ${MARKETPLACE} && claude plugin update ${PLUGIN}@${MARKETPLACE}\`, or git pull in your checkout.`;

export function parse(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
export function newer(latest, installed) { const a = parse(latest), b = parse(installed); return !!a && !!b && cmp(a, b) > 0; }

const claudeDir = () => path.join(os.homedir(), '.claude');
export const cachePath = () => path.join(claudeDir(), `${PLUGIN}-update-check.json`);
export const lockPath = () => path.join(claudeDir(), `${PLUGIN}-update-check.lock`);

function readJson(p) { try { const d = JSON.parse(fs.readFileSync(p, 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; } catch { return {}; } }
const manifestVersion = (p) => readJson(p).version;

export function writeCache(data) {
  let tmp = null;
  try {
    fs.mkdirSync(claudeDir(), { recursive: true });
    tmp = path.join(claudeDir(), `.${PLUGIN}-update-check.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, cachePath());
    tmp = null;
  } catch { /* silent */ } finally { if (tmp) try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
}

export function lockFresh(now) { try { return now - fs.statSync(lockPath()).mtimeMs / 1000 < LOCK_TTL; } catch { return false; } }
/** True when this process now owns the refresher lock (a stale lock is taken over). */
export function acquireLock(now) {
  try {
    fs.mkdirSync(claudeDir(), { recursive: true });
    if (fs.existsSync(lockPath()) && !lockFresh(now)) fs.rmSync(lockPath(), { force: true });
    fs.closeSync(fs.openSync(lockPath(), 'wx', 0o600));
    return true;
  } catch { return false; }
}
export function releaseLock() { try { fs.rmSync(lockPath(), { force: true }); } catch { /* ignore */ } }

export function marketplaceDir() {
  const plugins = path.join(claudeDir(), 'plugins');
  const known = readJson(path.join(plugins, 'known_marketplaces.json'))[MARKETPLACE];
  return (known && typeof known === 'object' && known.installLocation) || path.join(plugins, 'marketplaces', MARKETPLACE);
}

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', SSH_ASKPASS: 'true', GCM_INTERACTIVE: 'never' };
  delete env.DISPLAY;
  env.GIT_SSH_COMMAND ??= `ssh -o BatchMode=yes -o ConnectTimeout=${CONNECT_TIMEOUT}`;
  return env;
}
function git(args, cwd, deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('budget used');
  const r = spawnSync('git', args, { cwd: cwd || undefined, env: gitEnv(), encoding: 'utf8', timeout: left, stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout;
}

/** plugin.json version at the origin's HEAD, fetched into a throwaway bare repo (the clone is not touched). */
export function remoteVersion(clone, deadline) {
  const url = git(['remote', 'get-url', 'origin'], clone, deadline).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${PLUGIN}-update-`));
  try {
    git(['init', '-q', '--bare', tmp], null, deadline);
    git(['fetch', '-q', '--depth=1', '--no-tags', url, 'HEAD'], tmp, deadline);
    return JSON.parse(git(['show', 'FETCH_HEAD:.claude-plugin/plugin.json'], tmp, deadline)).version;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export function stale(cache, now) {
  const at = Number(cache.checked_at || 0);
  if (!Number.isFinite(at)) return true;
  return now - at >= (cache.ok === false ? RETRY : TTL);
}

/** Start `sessionstart_update.mjs --refresh` fully detached; the hook does not wait for it. */
export function spawnRefresher() {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--refresh'], { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

/** Background mode: one remote check, cache written atomically. Never throws. */
export function refresh(now = Date.now() / 1000, fetch = remoteVersion) {
  const clone = marketplaceDir();
  if (!fs.existsSync(clone) || !acquireLock(now)) return;
  try {
    const cache = readJson(cachePath());
    try {
      const got = fetch(clone, Date.now() + BUDGET * 1000);
      if (!parse(got)) throw new Error('no version');
      writeCache({ checked_at: now, ok: true, latest: got });
    } catch { writeCache({ checked_at: now, ok: false, latest: cache.latest ?? null }); }
  } finally { releaseLock(); }
}

/** Highest version known from the local clone and the cache; spawns the refresher when the cache is stale. */
export function latestVersion(now, spawnFn = spawnRefresher) {
  const clone = marketplaceDir();
  const cache = readJson(cachePath());
  if (stale(cache, now) && fs.existsSync(clone) && !lockFresh(now)) { try { spawnFn(); } catch { /* cannot spawn: stay quiet */ } }
  const known = [manifestVersion(path.join(clone, '.claude-plugin', 'plugin.json')), cache.latest].filter((v) => parse(v));
  return known.length ? known.reduce((a, b) => (cmp(parse(b), parse(a)) > 0 ? b : a)) : null;
}

export function decide(payload, { root = ROOT, now = Date.now() / 1000, spawnFn = spawnRefresher } = {}) {
  if (process.env.AAXIS_MEDUSA_NO_UPDATE_CHECK) return null;
  if (payload && payload.source === 'compact') return null;
  const installed = manifestVersion(path.join(root, '.claude-plugin', 'plugin.json'));
  if (!parse(installed)) return null;
  const latest = latestVersion(now, spawnFn);
  return latest && newer(latest, installed) ? { systemMessage: notice(latest, installed) } : null;
}

async function main() {
  if (process.argv.includes('--refresh')) { try { if (!process.env.AAXIS_MEDUSA_NO_UPDATE_CHECK) refresh(); } catch { /* silent */ } return; }
  let out = null;
  try { out = decide(JSON.parse(fs.readFileSync(0, 'utf8') || '{}')); } catch { /* never block a session */ }
  if (out) process.stdout.write(JSON.stringify(out));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
