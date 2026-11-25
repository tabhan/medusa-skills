// Shared helpers for the aaxis-medusa hooks. Every hook wraps main() in run(): own errors are swallowed.
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OVERRIDE_VAR = 'AAXIS_MEDUSA_ENFORCE';
export const MAX_CONTEXT = 1500;
const CONFIG_RE = /^medusa-config\.(ts|js|mjs|cjs)$/;

export const stateDir = () => path.join(os.homedir(), '.claude', 'aaxis-medusa-hook-state');

export function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

export function enforcementOff() {
  return process.env[OVERRIDE_VAR] === '0';
}

export function clip(text, n = MAX_CONTEXT) {
  return text.length > n ? text.slice(0, n - 1) + '…' : text;
}

export const posix = (p) => p.split(path.sep).join('/');

// ---------- output builders ----------
export const context = (event, text, max = MAX_CONTEXT) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: clip(text, max) } });
export const decision = (verdict, reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: verdict, permissionDecisionReason: clip(reason, 1500) } });
export const deny = (reason) => decision('deny', reason);
export const ask = (reason) => decision('ask', reason);
/** deny unless the human switched enforcement off, then advisory context only. */
export function denyOrAdvise(reason) {
  return enforcementOff() ? context('PreToolUse', `[advisory, ${OVERRIDE_VAR}=0] ${reason}`) : deny(reason);
}

// ---------- session state ----------
/** Stable per-session key: session_id, else a hash of transcript_path, else cwd + ppid (never a shared file). */
export function sessionKey(payload) {
  const p = payload || {};
  if (p.session_id) return String(p.session_id);
  const seed = p.transcript_path ? `t:${p.transcript_path}` : `c:${p.cwd || process.cwd()}:${process.ppid}`;
  return 'anon-' + crypto.createHash('sha1').update(seed).digest('hex').slice(0, 16);
}
export function statePath(sessionId) {
  return path.join(stateDir(), String(sessionId || 'none').replace(/[^\w.-]/g, '_') + '.json');
}
const freshState = () => ({ queried: false, queries: [], edits: [], model_changed: [], migrated: false, generated: false, stop_blocked: false });

/** Read-only view: [path, state]. Writers must use updateState(). */
export function loadState(sessionId) {
  const p = statePath(sessionId);
  let data = {};
  try { data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* none yet */ }
  return [p, { ...freshState(), ...data }];
}

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ } };

/**
 * Read-modify-write on the freshly re-read state (so concurrent hooks never lose each other's updates):
 * mutate(state) edits in place; the result is written atomically (tmp + rename) under a short lock.
 * Returns the saved state.
 */
export function updateState(sessionId, mutate) {
  const p = statePath(sessionId);
  const lock = p + '.lock';
  let held = false;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    for (let i = 0; i < 100 && !held; i++) {
      try { fs.closeSync(fs.openSync(lock, 'wx')); held = true; } catch {
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 3000) fs.rmSync(lock, { force: true }); } catch { /* raced */ }
        sleepSync(10 + (i % 5) * 5);
      }
    }
    const [, state] = loadState(sessionId);
    mutate(state);
    const tmp = `${p}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, p);
    return state;
  } catch { return loadState(sessionId)[1]; } finally {
    if (held) try { fs.rmSync(lock, { force: true }); } catch { /* ignore */ }
  }
}

export function gcState(days = 7) {
  try {
    const cutoff = Date.now() - days * 86400e3;
    for (const f of fs.readdirSync(stateDir())) {
      const p = path.join(stateDir(), f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true });
    }
  } catch { /* nothing to collect */ }
}

// ---------- project discovery (shared with the atlas CLI and setup: atlas/projroot.mjs) ----------
import { findProject, realNearest, resolveGeneration, atlasBase } from '../../atlas/projroot.mjs';
export { findProject, realNearest };

export function projectFor(payload) {
  const cwd = payload.cwd || process.cwd();
  const fp = (payload.tool_input || {}).file_path;
  return (fp && findProject(path.resolve(cwd, fp))) || findProject(cwd);
}

// ---------- project notes (atlas/notes.mjs) ----------
let notesMod;
/** Lazily imported notes + memory modules; null when unavailable (hooks must stay quiet). */
export async function notesLib() {
  if (notesMod !== undefined) return notesMod;
  try {
    notesMod = { notes: await import(pathToFileURL(path.join(PLUGIN_ROOT, 'atlas', 'notes.mjs')).href), memory: await import(pathToFileURL(path.join(PLUGIN_ROOT, 'atlas', 'memory.mjs')).href) };
  } catch { notesMod = null; }
  return notesMod;
}

/** The index generation current right now (read once per caller). */
export const atlasDir = (root) => resolveGeneration(atlasBase(root));
export function medusaVersion(root) {
  try { return JSON.parse(fs.readFileSync(path.join(atlasDir(root), 'manifest.json'), 'utf8')).medusa_version || null; } catch { return null; }
}

// ---------- atlas contract: search(root,{term,shard,limit}) -> {state,hits}; indexState(root) ----------
let atlasMod;
async function atlas() {
  if (atlasMod !== undefined) return atlasMod;
  atlasMod = null;
  try {
    const file = process.env.AAXIS_MEDUSA_ATLAS_MODULE || path.join(PLUGIN_ROOT, 'atlas', 'search.mjs');
    if (fs.existsSync(file)) atlasMod = await import(pathToFileURL(file).href);
  } catch { atlasMod = null; }
  return atlasMod;
}

/** 'ok' | 'stale' | 'missing' (legacy view). Falls back to manifest presence when atlas/search.mjs is unavailable. */
export async function indexState(root) {
  try {
    const m = await atlas();
    if (m && typeof m.indexState === 'function') return await m.indexState(root);
  } catch { /* fall through */ }
  return fs.existsSync(path.join(atlasDir(root), 'manifest.json')) ? 'ok' : 'missing';
}

const LEGACY = { ok: { state: 'fresh', reasons: [] }, stale: { state: 'stale', reasons: ['src'] }, missing: { state: 'unusable', cause: 'missing', reasons: ['no index'] } };
/**
 * {state:'fresh'|'stale'|'unusable', cause?, reasons} (see atlas/index.mjs indexHealth). Never throws.
 * An atlas module without indexHealth (test stubs) is mapped from its indexState.
 */
export async function indexHealth(root) {
  try {
    const m = await atlas();
    if (m && typeof m.indexHealth === 'function') return await m.indexHealth(root);
  } catch { return { state: 'unusable', cause: 'corrupt', reasons: ['unreadable index'] }; }
  return { ...LEGACY[await indexState(root)] || LEGACY.missing, shards: [] };
}

export async function atlasSearch(root, term, limit = 1) {
  try {
    const m = await atlas();
    if (m && typeof m.search === 'function') {
      const r = await m.search(root, { term, limit });
      return (r && r.hits) || [];
    }
  } catch { /* swallow */ }
  return [];
}

export function hitLine(h) {
  const where = h.src || h.loc || (h.file ? `${h.file}${h.line ? ':' + h.line : ''}` : '');
  return `[${h.shard || h.kind || '?'}] ${h.id}  ${h.text || ''}  ${where}`.trim();
}

const CAUSE = { missing: 'MISSING', corrupt: 'CORRUPT (unreadable manifest)', schema: 'INCOMPATIBLE (schema version mismatch)', lockfile: 'UNUSABLE (lockfile changed)' };
export const buildCommand = (root) => `medusa-atlas build --project ${root}`;

/** One status line. `health` is an indexHealth result (or the legacy 'ok'|'stale'|'missing'); `note` is appended (rebuild outcome). */
export function indexLine(root, health, note = '') {
  const h = typeof health === 'string' ? LEGACY[health] || LEGACY.missing : health;
  const tail = note ? ` ${note}` : '';
  if (h.state === 'fresh') return 'atlas index: fresh.';
  if (h.state === 'stale') return `atlas index: STALE (still answers; ${(h.reasons || []).join(', ') || 'behind src'}).${tail || ` Rebuild: ${buildCommand(root)}`}`;
  return `atlas index: ${CAUSE[h.cause] || 'MISSING'}. Rebuild: ${buildCommand(root)}${tail}`;
}

// ---------- background reindex (Stop / SessionStart only: never from an edit or a query) ----------
export const REBUILD_ENV = 'AAXIS_MEDUSA_AUTO_REBUILD'; // "0" turns the scheduled rebuild off (tests, CI)
export const REBUILD_BIN_ENV = 'AAXIS_MEDUSA_REBUILD_BIN'; // test seam: replaces bin/medusa-atlas for the detached rebuild
export const REBUILD_MIN_GAP = 60_000; // ms between two spawns even when the previous one already exited

function spawnDetached(cmd) {
  const child = spawn(process.execPath, cmd, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => {});
  child.unref();
  try { if (child.pid) os.setPriority(child.pid, 19); } catch { /* best effort */ }
  return child;
}
const pidAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const readJson = (p) => { try { const v = JSON.parse(fs.readFileSync(p, 'utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };

/**
 * For a stale-usable index: start at most ONE detached, low-priority `medusa-atlas build --background`. It is not started while a
 * build holds the lock, a previous spawn is alive or under REBUILD_MIN_GAP old, or when the index is not stale-usable.
 * Returns {outcome:'started'|'running'|'skipped'|'disabled', warning?}; warning names a failed earlier rebuild (old index kept, retried now).
 */
export async function scheduleRebuild(root, { spawn: spawnFn = spawnDetached, health } = {}) {
  if (process.env[REBUILD_ENV] === '0') return { outcome: 'disabled' };
  try {
    const h = health || await indexHealth(root);
    if (h.state !== 'stale') return { outcome: 'skipped' };
    const base = atlasBase(root);
    const fail = readJson(path.join(base, '.rebuild-failed.json'));
    const warning = fail ? `last background atlas rebuild failed ${fail.count || 1} time(s) (${fail.reason || 'unknown'}); old index kept, retrying` : undefined;
    const lock = readJson(path.join(base, '.lock'));
    if (lock && pidAlive(lock.pid) && Date.now() - (lock.time || 0) < 10 * 60 * 1000) return { outcome: 'running', warning };
    const markFile = path.join(base, '.rebuild-kick.json');
    const prev = readJson(markFile) || {};
    if (pidAlive(prev.pid) || Date.now() - (prev.ts || 0) < REBUILD_MIN_GAP) return { outcome: 'running', warning };
    // claim the kick before spawning so two hooks racing here cannot both start one
    fs.mkdirSync(base, { recursive: true });
    try { fs.rmSync(markFile, { force: true }); fs.writeFileSync(markFile, JSON.stringify({ pid: 0, ts: Date.now() }), { flag: 'wx' }); } catch { return { outcome: 'running', warning }; }
    const bin = process.env[REBUILD_BIN_ENV] || path.join(PLUGIN_ROOT, 'bin', 'medusa-atlas');
    const child = spawnFn([bin, 'build', '--project', root, '--background']);
    fs.writeFileSync(markFile, JSON.stringify({ pid: child.pid || 0, ts: Date.now() }));
    return { outcome: 'started', warning };
  } catch { return { outcome: 'skipped' }; }
}

// ---------- hook runner ----------
/** Reads payload, runs fn(payload) -> output|null, prints JSON. Never throws, always exits 0. */
export async function run(fn) {
  let out = null;
  try {
    const raw = readStdin();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    out = await fn(payload);
  } catch { out = null; }
  try { if (out) process.stdout.write(JSON.stringify(out)); } catch { /* ignore */ }
  process.exitCode = 0;
}

export const isMain = (metaUrl) => {
  try { return process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === metaUrl; } catch { return false; }
};

// ---------- override-switch (human-only) ----------
/** Quotes, backslashes, whitespace removed so AAXIS_MEDUSA_"ENFORCE" and split strings still match. */
export const flat = (s) => String(s).replace(/["'\\\s+]/g, '').toUpperCase();
export const FLAT_VAR = flat(OVERRIDE_VAR);
const unicodeDecode = (t) => String(t).replace(/\\u\{?([0-9a-f]{1,6})\}?/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return m; } });

/** File names the model must never make carry the switch (matched on the basename). */
export const ENV_FILE_RE = /^(?:\.env[\w.-]*|\.envrc|settings[\w.-]*\.json|\.(?:bash|zsh)rc|\.bash_profile|\.bash_login|\.zprofile|\.zshenv|\.zlogin|\.profile|config\.fish|environment|[\w.-]+\.conf)$/i;
export const isEnvFile = (p) => {
  const b = path.basename(String(p));
  return ENV_FILE_RE.test(b) && (b !== 'environment' || /\/etc\/environment$/.test(String(p))) && (!/\.conf$/i.test(b) || /environment\.d\//.test(String(p)));
};
export const isSettingsJson = (p) => /^settings[\w.-]*\.json$/i.test(path.basename(String(p)));
/** `.claude/settings*.json`: Bash must never write these. */
export const isClaudeSettings = (p) => /(?:^|\/)\.claude\/settings[\w.-]*\.json$/i.test(String(p).split(path.sep).join('/'));

function hasKey(v, key) {
  if (!v || typeof v !== 'object') return false;
  for (const [k, x] of Object.entries(v)) if (k === key || hasKey(x, key)) return true;
  return false;
}

/** Content a Write/Edit/MultiEdit would leave in the file (existing file read for edits), or just the new text. */
export function resultingContent(abs, ti) {
  if (typeof ti.content === 'string') return ti.content;
  let cur;
  try { cur = fs.readFileSync(abs, 'utf8'); } catch { return null; }
  const edits = Array.isArray(ti.edits) ? ti.edits : [{ old_string: ti.old_string, new_string: ti.new_string, replace_all: ti.replace_all }];
  for (const e of edits) {
    if (!e || typeof e.old_string !== 'string' || typeof e.new_string !== 'string') continue;
    cur = e.replace_all ? cur.split(e.old_string).join(e.new_string) : cur.replace(e.old_string, () => e.new_string);
  }
  return cur;
}

/** Write/Edit to settings*.json / .env* / rc files that would set the switch. JSON targets are decoded (\uXXXX caught). */
export function attemptsOverrideText(filePath, newText, ti = {}) {
  if (!isEnvFile(filePath)) return false;
  if (isSettingsJson(filePath)) {
    const full = resultingContent(String(filePath), ti);
    if (full !== null) { try { return hasKey(JSON.parse(full), OVERRIDE_VAR); } catch { /* invalid JSON: textual check */ } }
  }
  return flat(unicodeDecode(newText)).includes(FLAT_VAR);
}
