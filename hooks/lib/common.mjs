// Shared helpers for the aaxis-medusa hooks. Every hook wraps main() in run(): own errors are swallowed.
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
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

// ---------- project discovery ----------
const hasConfig = (dir) => { try { return fs.readdirSync(dir).some((f) => CONFIG_RE.test(f)); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

function lockfileDir(dir) {
  return ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'].some((f) => fs.existsSync(path.join(dir, f)));
}
const hasGit = (dir) => fs.existsSync(path.join(dir, '.git'));
function isBoundary(dir) {
  if (hasGit(dir) || lockfileDir(dir)) return true;
  const pkg = readJson(path.join(dir, 'package.json'));
  return !!(pkg && pkg.workspaces);
}

/** Topmost ancestor (from backend) with the lockfile / workspaces, never climbing past a .git directory. */
function workspaceRoot(backend) {
  let best = backend;
  for (let d = backend, prev = ''; d !== prev; prev = d, d = path.dirname(d)) {
    const pkg = readJson(path.join(d, 'package.json'));
    if (lockfileDir(d) || (pkg && pkg.workspaces)) best = d;
    if (hasGit(d)) break;
  }
  return best;
}

function backendBelow(dir) {
  const cfg = readJson(path.join(dir, '.medusa-ai', 'config.json'));
  if (cfg && typeof cfg.backend === 'string' && hasConfig(path.join(dir, cfg.backend))) return path.join(dir, cfg.backend);
  if (hasConfig(dir)) return dir;
  for (const group of ['apps', 'packages']) {
    const base = path.join(dir, group);
    if (!isDir(base)) continue;
    for (const n of fs.readdirSync(base).sort()) if (hasConfig(path.join(base, n))) return path.join(base, n);
  }
  return null;
}

/** realpath of the nearest existing ancestor + the not-yet-existing remainder (so new files resolve through symlinked dirs). */
export function realNearest(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { /* climb */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.push(path.basename(cur)); cur = up;
  }
}

/**
 * {backend, root} for the Medusa project containing `start` (file or dir), or null. Climbs only to the first
 * project boundary (.git, lockfile, package.json with workspaces); only then looks below that root.
 */
export function findProject(start) {
  if (!start) return null;
  let d = realNearest(start);
  try { if (!fs.statSync(d).isDirectory()) d = path.dirname(d); } catch { d = path.dirname(d); }
  for (let prev = ''; d !== prev; prev = d, d = path.dirname(d)) {
    if (hasConfig(d)) return { backend: d, root: workspaceRoot(d) };
    if (isBoundary(d)) {
      const b = backendBelow(d);
      return b ? { backend: b, root: workspaceRoot(b) } : null;
    }
  }
  return null;
}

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

export const atlasDir = (root) => path.join(root, '.medusa-ai', 'atlas');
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

/** 'ok' | 'stale' | 'missing'. Falls back to manifest presence when atlas/search.mjs is unavailable. */
export async function indexState(root) {
  try {
    const m = await atlas();
    if (m && typeof m.indexState === 'function') return await m.indexState(root);
  } catch { /* fall through */ }
  return fs.existsSync(path.join(root, '.medusa-ai', 'atlas', 'manifest.json')) ? 'ok' : 'missing';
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

export function indexLine(root, state) {
  if (state === 'ok') return 'atlas index: fresh.';
  if (state === 'stale') return `atlas index: STALE (still answers). Rebuild: medusa-atlas build --project ${root}`;
  return `atlas index: MISSING. Build it once: medusa-atlas build --project ${root}`;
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
