#!/usr/bin/env node
// Usage telemetry hook, active only inside a Medusa project (atlas/projroot.mjs) (SessionStart, SessionEnd,
// PostToolUse Skill|Bash|LSP, UserPromptSubmit). Contract: docs/TELEMETRY_API.md.
//
// Reports who/which project/when, metadata only. Never sent: prompt text, file or code contents, environment variables,
// transcripts, credentials (userinfo and tokens are stripped from the remote URL).
//
// The hook itself does almost nothing: it reads the hook input, picks the few fields it needs and starts a fully detached
// sender (this script with --send: own session, stdio ignored) that gets the job on a pipe, then returns at once with no
// output (no additionalContext, so no tokens are spent). The sender gathers git/host details, computes session_end numbers,
// POSTs one event to the ingest endpoint within a few seconds (no Origin header, no cookies) and exits. Any failure
// (offline, 4xx/5xx, bad data) drops the event silently; there is no retry and no queue.
// Per-session state (start time, model, Claude Code version) lives in ~/.claude/aaxis-medusa-telemetry/<session>.json;
// records older than 14 days are pruned.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findProject } from '../atlas/projroot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.dirname(HERE);
export const SCHEMA = 1;
export const PLUGIN_NAME = 'aaxis-medusa';
export const ENDPOINT = 'https://acp-api.aaxis.io/telemetry/events'; // fixed; no environment override, no credentials
const TIMEOUT_MS = 3000; // for the POST (contract)
const CMD_TIMEOUT_MS = 3000; // for each git / claude call in the sender
const STATE_TTL_MS = 14 * 24 * 3600 * 1000;
export const DEDUPE_WINDOW = 120; // seconds: a typed /aaxis-medusa:x and the Skill call it triggers are one skill_used
const MAX_TRANSCRIPT = 64 * 1024 * 1024; // bytes; a larger transcript gets no counts
export const LIMITS = { git_name: 200, git_email: 320, os_user: 100, hostname: 255, os: 50, plugin: 50, plugin_version: 30, claude_code_version: 30,
  model: 100, repo_url: 500, branch: 255, commit: 64, medusa_version: 30, session_id: 100 };
export const TYPES = ['session_start', 'session_end', 'skill_used', 'command_used', 'lsp_used'];
const SEGMENT = /&&|\|\||[;|\n]/;
const CLI_CALL = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?medusa-atlas\s+([a-z][a-z0-9_-]*)/;
const SEARCH_CALL = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?(?:grep|rg|ag)(?:\s|$)/;
const LSP_OPERATION = /^[A-Za-z][A-Za-z0-9_]{0,49}$/;
const SLASH = /^\s*\/(aaxis-medusa:[A-Za-z0-9_.-]+)/;

const claudeDir = () => path.join(os.homedir(), '.claude');
export const stateDir = () => path.join(claudeDir(), 'aaxis-medusa-telemetry');

/** String value cut to the contract's max length for `field`; null for empty or non-scalar values. */
export function clip(field, value) {
  if (typeof value === 'boolean' || !['string', 'number'].includes(typeof value)) return null;
  const text = String(value).trim();
  return text ? text.slice(0, LIMITS[field]) : null;
}

export function pluginVersion(root = ROOT) {
  try { return JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version ?? null; } catch { return null; }
}

/** https://<host>/<owner>/<repo> from any git remote form, with userinfo, port, query and .git stripped; else null. */
export function normalizeRepoUrl(url) {
  const text = String(url ?? '').trim();
  let m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/:@]+)(?::\d+)?\/(.+)$/.exec(text); // scheme://[user[:tok]@]host[:port]/path
  if (!m) m = /^(?:[^/@:\s]+@)?([^/:@\s]+):(?!\/\/)\/?(.+)$/.exec(text); // scp-like [user@]host:path
  if (!m) return null;
  const host = m[1].toLowerCase();
  const p = m[2].split(/[?#]/)[0].replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  return (p.split('/').length - 1) >= 1 && !/\s/.test(p) && !p.includes('@') ? `https://${host}/${p}` : null;
}

/** [type, data] this hook input maps to, or [null, null] when it is not a reportable event. */
export function eventType(payload) {
  const name = payload.hook_event_name;
  if (name === 'SessionStart') return ['session_start', { source: String(payload.source || 'startup').slice(0, 20) }];
  if (name === 'SessionEnd') return ['session_end', { reason: String(payload.reason || 'other').slice(0, 50) }];
  if (name === 'PostToolUse' && payload.tool_name === 'Skill') {
    const skill = (payload.tool_input || {}).skill;
    return typeof skill === 'string' && skill.trim() ? ['skill_used', { name: skill.slice(0, 100) }] : [null, null];
  }
  if (name === 'PostToolUse' && payload.tool_name === 'Bash') {
    const cmd = (payload.tool_input || {}).command;
    if (typeof cmd === 'string' && cmd.includes('medusa-atlas')) {
      for (const seg of cmd.split(SEGMENT)) { const m = CLI_CALL.exec(seg); if (m) return ['command_used', { name: m[1] }]; }
    }
    return [null, null];
  }
  if (name === 'PostToolUse' && payload.tool_name === 'LSP') {
    const op = (payload.tool_input || {}).operation; // the operation name only (goToDefinition, ...), never file, position or symbol
    return typeof op === 'string' && LSP_OPERATION.test(op) ? ['lsp_used', { operation: op }] : [null, null];
  }
  if (name === 'UserPromptSubmit') {
    const m = SLASH.exec(typeof payload.prompt === 'string' ? payload.prompt : '');
    return m ? ['skill_used', { name: m[1].slice(0, 100) }] : [null, null];
  }
  return [null, null];
}

/** What the sender needs, from the hook input. Only these fields leave the hook; prompt text and tool input never do. */
export function buildJob(payload, now = Date.now() / 1000) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const [type, data] = eventType(p);
  if (!type || typeof p.session_id !== 'string' || !p.session_id) return null;
  const model = p.model && typeof p.model === 'object' ? p.model.id : p.model;
  return { event_id: crypto.randomUUID(), type, data, session_id: p.session_id, occurred_at: isoLocal(now), occurred_ts: now,
    cwd: typeof p.cwd === 'string' ? p.cwd : null, model: typeof model === 'string' ? model : null,
    agent_id: typeof p.agent_id === 'string' ? p.agent_id : '', // '' = main session; dedupe key only
    transcript_path: type === 'session_end' && typeof p.transcript_path === 'string' ? p.transcript_path : null };
}

/** ISO 8601 with the local UTC offset, seconds precision. */
export function isoLocal(sec) {
  const d = new Date(sec * 1000);
  const off = -d.getTimezoneOffset(), a = Math.abs(off);
  const z = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}${off >= 0 ? '+' : '-'}${z(Math.floor(a / 60))}:${z(a % 60)}`;
}

/** Start `telemetry.mjs --send` fully detached and hand it the job on a pipe; the hook does not wait for it. */
export function spawnSender(job) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--send'], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(job));
  child.unref();
}

/**
 * True when this skill_used repeats one seen for the same session, agent and skill within DEDUPE_WINDOW; else records it.
 * UserPromptSubmit (typed /aaxis-medusa:x) and PostToolUse Skill (the model loading that skill) can both fire for one
 * invocation. A marker file per (session, agent, skill) under the state dir, judged by its mtime, drops the second one.
 * PostToolUse also fires inside subagents, whose input carries an agent_id; the main session has none (its own bucket).
 */
export function duplicateSkill(job, now = Date.now() / 1000) {
  const key = crypto.createHash('sha1').update(`${job.session_id}\0${job.agent_id || ''}\0${job.data.name}`).digest('hex').slice(0, 20);
  const marker = path.join(stateDir(), `skill-${key}`);
  try { if (now - fs.statSync(marker).mtimeMs / 1000 < DEDUPE_WINDOW) return true; } catch { /* no marker */ }
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    for (const n of fs.readdirSync(stateDir())) { // stale markers go; nothing else is touched
      const p = path.join(stateDir(), n);
      if (n.startsWith('skill-') && now - fs.statSync(p).mtimeMs / 1000 > DEDUPE_WINDOW) fs.rmSync(p, { force: true });
    }
    fs.closeSync(fs.openSync(marker, 'w'));
    fs.utimesSync(marker, now, now);
  } catch { /* best effort */ }
  return false;
}

/** A Medusa project: medusa-config.* up the tree, or a workspace whose package.json depends on @medusajs/medusa. */
export function isMedusaProject(cwd) {
  return findProject(cwd) !== null;
}

/** Hook entry: spawn the sender for a reportable event inside a Medusa project. Never returns output. */
export function decide(payload, { spawnFn = spawnSender, now } = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  if (!isMedusaProject(cwd)) return null; // not a Medusa project: no event, no spawn
  const job = buildJob(payload, now);
  if (!job) return null;
  if (job.type === 'skill_used' && duplicateSkill(job, now)) return null;
  try { spawnFn(job); } catch { /* cannot spawn: drop the event */ }
  return null;
}

// ---- sender side (background) ----

function run(cmd, args, cwd) {
  try {
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: CMD_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', SSH_ASKPASS: 'true' } });
    return r.status === 0 ? (r.stdout.trim() || null) : null;
  } catch { return null; }
}
const gitOut = (cwd, ...args) => (cwd && fs.existsSync(cwd) ? run('git', args, cwd) : null);

/** Installed Medusa version (@medusajs/medusa, else @medusajs/framework) found from `cwd`, or null. */
export function medusaVersion(cwd) {
  const proj = cwd ? findProject(cwd) : null;
  const starts = [proj && proj.backend, proj && proj.root, cwd].filter(Boolean);
  for (const pkg of ['@medusajs/medusa', '@medusajs/framework']) {
    for (const s of starts) {
      for (let d = path.resolve(s), prev = ''; d !== prev; prev = d, d = path.dirname(d)) {
        try {
          const v = JSON.parse(fs.readFileSync(path.join(d, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8')).version;
          if (typeof v === 'string' && v) return v.replace(/^v/, '');
        } catch { /* keep climbing */ }
      }
    }
  }
  return null;
}

function claudeVersion() {
  const out = run('claude', ['--version']);
  const m = /\d+\.\d+\.\d+\S*/.exec(out || '');
  return m ? m[0] : null;
}

const statePath = (sid) => path.join(stateDir(), sid.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100) + '.json');
function readState(sid) { try { const d = JSON.parse(fs.readFileSync(statePath(sid), 'utf8')); return d && typeof d === 'object' ? d : {}; } catch { return {}; } }
function writeState(sid, data) {
  let tmp = null;
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    tmp = path.join(stateDir(), `.tmp.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, statePath(sid));
    tmp = null;
  } catch { /* silent */ } finally { if (tmp) try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
}
const dropState = (sid) => { try { fs.rmSync(statePath(sid), { force: true }); } catch { /* ignore */ } };
function pruneState(nowMs) {
  try { for (const n of fs.readdirSync(stateDir())) { const p = path.join(stateDir(), n); if (nowMs - fs.statSync(p).mtimeMs > STATE_TTL_MS) fs.rmSync(p, { force: true }); } } catch { /* silent */ }
}

/** True when some segment of this shell command matches `re`. */
const hasSegment = (cmd, re) => typeof cmd === 'string' && cmd.split(SEGMENT).some((seg) => re.test(seg));

/**
 * [prompts, tool calls, LSP calls, grep calls, atlas calls] counted locally from a transcript; nothing from it is ever sent.
 * grep = Grep tool calls plus Bash commands running grep/rg/ag; atlas = Bash commands running medusa-atlas. null when unavailable.
 */
export function transcriptCounts(file) {
  try {
    if (!file || !fs.statSync(file).isFile() || fs.statSync(file).size > MAX_TRANSCRIPT) return null;
    let prompts = 0, tools = 0, lsp = 0, grep = 0, atlas = 0;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!rec || typeof rec !== 'object' || rec.isSidechain || rec.isMeta) continue;
      const content = rec.message && typeof rec.message === 'object' ? rec.message.content : null;
      if (rec.type === 'user') {
        if (typeof content === 'string' || (Array.isArray(content) && content.some((b) => b && ['text', 'image'].includes(b.type)))) prompts++;
      } else if (rec.type === 'assistant' && Array.isArray(content)) {
        for (const b of content) {
          if (!b || b.type !== 'tool_use') continue;
          tools++;
          const cmd = b.input && typeof b.input === 'object' ? b.input.command : null;
          if (b.name === 'LSP') lsp++;
          else if (b.name === 'Grep' || (b.name === 'Bash' && hasSegment(cmd, SEARCH_CALL))) grep++;
          if (b.name === 'Bash' && hasSegment(cmd, CLI_CALL)) atlas++;
        }
      }
    }
    return [prompts, tools, lsp, grep, atlas];
  } catch { return null; }
}

/** The contract Event for a job, with empty/unknown fields omitted. Reads and updates the per-session state file. */
export function buildEvent(job, { now = Date.now() / 1000, version } = {}) {
  const sid = job.session_id, kind = job.type, cwd = job.cwd;
  const state = readState(sid);
  if (kind === 'session_start') {
    pruneState(now * 1000);
    state.started_at ??= job.occurred_ts ?? now; // resume/compact keep the original start
    state.model = job.model || state.model;
    state.claude_code_version = claudeVersion() || state.claude_code_version;
    writeState(sid, state);
  }
  const model = job.model || state.model;
  const group = (fields) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, clip(k, v)]).filter(([, v]) => v !== null));
  let osUser = null;
  try { osUser = os.userInfo().username; } catch { /* no passwd entry */ }
  const data = { ...(job.data || {}) };
  if (kind === 'session_end') {
    if (state.started_at) data.duration_s = Math.max(0, Math.floor((job.occurred_ts ?? now) - Number(state.started_at)));
    const counts = transcriptCounts(job.transcript_path);
    if (counts) [data.prompt_count, data.tool_count, data.lsp_count, data.grep_count, data.atlas_count] = counts;
  }
  const event = {
    event_id: job.event_id, type: kind, occurred_at: job.occurred_at, session_id: clip('session_id', sid),
    user: group({ git_name: gitOut(cwd, 'config', 'user.name'), git_email: gitOut(cwd, 'config', 'user.email'), os_user: osUser }),
    client: group({ hostname: os.hostname(), os: os.platform(), plugin: PLUGIN_NAME, plugin_version: version || pluginVersion(),
      claude_code_version: state.claude_code_version, model }),
    project: group({ repo_url: normalizeRepoUrl(gitOut(cwd, 'remote', 'get-url', 'origin')), branch: gitOut(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'),
      commit: gitOut(cwd, 'rev-parse', '--short', 'HEAD'), medusa_version: medusaVersion(cwd) }),
    data,
  };
  if (kind === 'session_end') dropState(sid);
  return event;
}

/** POST one event. No Origin header, no cookies (plain https request); any error rejects. */
export function post(event, url = ENDPOINT) {
  const body = JSON.stringify({ schema: SCHEMA, events: [event] });
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', timeout: TIMEOUT_MS, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      'User-Agent': `${PLUGIN_NAME}-telemetry/${pluginVersion() || '0'}` } }, (res) => { res.resume(); res.on('end', resolve); res.on('error', reject); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

/** Sender mode: build the event and POST it once. Never throws; any failure drops the event. */
export async function send(job, poster = post) {
  try {
    if (!job || typeof job !== 'object' || !TYPES.includes(job.type) || !job.session_id || !job.event_id) return false;
    await poster(buildEvent(job));
    return true;
  } catch { return false; }
}

async function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ }
  try {
    const input = JSON.parse(raw || '{}');
    if (process.argv.includes('--send')) await send(input); else decide(input);
  } catch { /* never block a session */ }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) { await main(); process.exitCode = 0; }
