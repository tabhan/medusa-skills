// Project notes (<root>/.medusa-ai/notes/<slug>.md): parsing, linting, anchor resolution and the query API.
// Pure functions over plain objects so the build extractor, the CLI and the hooks share one implementation.
// Format spec: docs/notes.md.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseRange, satisfies } from './semver.mjs';
import { readShardAll } from './store.mjs';

export const NOTES_DIR = path.join('.medusa-ai', 'notes');
export const KINDS = ['gotcha', 'decision', 'recipe'];
export const SURFACES = ['always', 'anchored'];
/** anchor type -> shards its value is resolved against (path is a glob over the file tree). */
export const ANCHOR_SHARDS = {
  workflow: ['workflows'], step: ['steps'], hook: ['hooks'], module: ['modules'], service: ['services'], model: ['models'],
  link: ['links'], route: ['routes'], middleware: ['middlewares'], event: ['events'], subscriber: ['subscribers'],
  job: ['jobs'], zone: ['zones'],
};
export const ANCHOR_TYPES = [...Object.keys(ANCHOR_SHARDS), 'path'];
export const ALWAYS_CAP = 40;
export const BODY_MAX = 2000;
export const NOTE_LINES_PER_QUERY = 5;

const SECRET = /(?:\b(?:password|passwd|secret|token|cookie|api[_-]?key|session(?:id)?)\w*\s*=\s*\S+|\b(?:password|passwd|secret|token|api[_-]?key)s?\s+(?:is|was)\s+\S+|\b(?:password|passwd|secret|token|api[_-]?key)\w*\s*:\s*[A-Za-z0-9+/_\-.]{16,}\s*$|\bbearer\s+[A-Za-z0-9._\-]{20,}|PHPSESSID=\S+)/im;
const FIELDS = ['id', 'wf_id', 'export', 'hook', 'workflow_export', 'link_name', 'module', 'model', 'table', 'path', 'matcher', 'subscriberId', 'const', 'name', 'method'];

export class NoteError extends Error {}

export const norm = (s) => String(s).toLowerCase().replace(/[-_\s]/g, '');
export const notesDir = (root) => path.join(root, NOTES_DIR);

export function noteFiles(root) {
  try { return fs.readdirSync(notesDir(root)).filter((f) => f.endsWith('.md')).sort().map((f) => path.join(notesDir(root), f)); } catch { return []; }
}

/** mtime+size stamp of the note files, or null when there are none. */
export function fingerprint(root) {
  const h = crypto.createHash('sha1');
  let seen = false;
  for (const f of noteFiles(root)) {
    try { const st = fs.statSync(f); seen = true; h.update(`${path.basename(f)}\0${Math.floor(st.mtimeMs)}\0${st.size}\n`); } catch { /* vanished */ }
  }
  return seen ? h.digest('hex') : null;
}

function splitFlow(text) {
  const items = [];
  let cur = '', quote = null;
  for (const ch of text) {
    if (quote) { cur += ch; if (ch === quote) quote = null; } else if (ch === '"' || ch === "'") { quote = ch; cur += ch; } else if (ch === ',') { items.push(cur); cur = ''; } else cur += ch;
  }
  items.push(cur);
  return items.map((i) => i.trim()).filter(Boolean);
}

function unquote(v) {
  v = v.trim();
  return v.length >= 2 && v[0] === v[v.length - 1] && (v[0] === '"' || v[0] === "'") ? v.slice(1, -1) : v;
}

/** {meta, body}; throws NoteError when the leading `---` block is absent or unterminated. */
export function splitFrontmatter(text) {
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== '---') throw new NoteError('missing frontmatter');
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (lines[i].trim() === '---') { end = i; break; }
  if (end < 0) throw new NoteError('unterminated frontmatter');
  const meta = {};
  let key = null;
  for (const line of lines.slice(1, end)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    const top = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (item && key && Array.isArray(meta[key])) meta[key].push(unquote(item[1]));
    else if (top && !line.startsWith(' ')) {
      key = top[1];
      const v = top[2].trim();
      if (v.startsWith('[') && v.endsWith(']')) meta[key] = splitFlow(v.slice(1, -1)).map(unquote);
      else if (v === '') meta[key] = [];
      else meta[key] = unquote(v);
    }
  }
  return { meta, body: lines.slice(end + 1).join('\n').trim() };
}

export function parseAnchor(raw) {
  const s = String(raw);
  const i = s.indexOf(':');
  const type = i < 0 ? '' : s.slice(0, i).trim().toLowerCase();
  const value = i < 0 ? '' : s.slice(i + 1).trim();
  if (!type || !ANCHOR_TYPES.includes(type) || !value) throw new NoteError(`bad anchor '${raw}' (types: ${ANCHOR_TYPES.join(', ')})`);
  return { type, value };
}

/** Validated note (no anchor resolution); throws NoteError with the reason it is skipped. */
export function parseNote(slug, text, { rangeCheck = true } = {}) {
  const { meta, body } = splitFrontmatter(text);
  const title = typeof meta.title === 'string' ? meta.title : '';
  if (!title) throw new NoteError('missing title');
  if (!meta.kind) throw new NoteError(`missing kind (use ${KINDS.join('|')})`);
  if (!KINDS.includes(meta.kind)) throw new NoteError(`unknown kind '${meta.kind}' (use ${KINDS.join('|')})`);
  if (!SURFACES.includes(meta.surface)) throw new NoteError(`surface must be ${SURFACES.join('|')}`);
  let raw = meta.anchors || [];
  if (typeof raw === 'string') raw = [raw];
  const anchors = raw.map(parseAnchor);
  if (meta.surface === 'anchored' && !anchors.length) throw new NoteError('surface: anchored needs anchors');
  const medusa = typeof meta.medusa === 'string' && meta.medusa ? meta.medusa : null;
  if (medusa && rangeCheck) {
    try { parseRange(medusa); } catch (e) { throw new NoteError(`bad medusa range '${medusa}': ${e.message}`); }
  }
  if (SECRET.test(text)) throw new NoteError('looks like it contains a secret (password=/token/cookie); notes must not hold secrets');
  return { id: slug, keys: [slug], title, kind: meta.kind, declared: meta.surface, anchors, medusa, updated: String(meta.updated || ''), body: body.slice(0, BODY_MAX) };
}

const mtimeDate = (p) => new Date(fs.statSync(p).mtimeMs).toISOString().slice(0, 10);

/** {notes:[parsed], skipped:[[slug, reason]]} for every notes/*.md. */
export function readNotes(root) {
  const notes = [], skipped = [];
  for (const f of noteFiles(root)) {
    const slug = path.basename(f).slice(0, -3);
    try {
      const n = parseNote(slug, fs.readFileSync(f, 'utf8'));
      if (!n.updated) n.updated = mtimeDate(f);
      notes.push(n);
    } catch (e) {
      if (e instanceof NoteError) skipped.push([slug, e.message]); else throw e;
    }
  }
  return { notes, skipped };
}

// -- anchor resolution ----------------------------------------------------------------------------------------

/** `**` crosses directories, `*` and `?` do not. */
export function globRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length;) {
    if (pattern.startsWith('**/', i)) { out += '(?:.*/)?'; i += 3; } else if (pattern.startsWith('**', i)) { out += '.*'; i += 2; } else if (pattern[i] === '*') { out += '[^/]*'; i++; } else if (pattern[i] === '?') { out += '[^/]'; i++; } else { out += pattern[i].replace(/[.+^${}()|[\]\\]/g, '\\$&'); i++; }
  }
  return new RegExp(`^${out}$`);
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.medusa-ai', '.medusa', 'dist', '.next']);

function pathLive(root, pattern) {
  const rx = globRegex(pattern);
  const wild = pattern.search(/[*?]/);
  const prefix = wild < 0 ? pattern : pattern.slice(0, wild);
  const baseRel = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/')) : '';
  const explicitSkip = SKIP_DIRS.has(pattern.split('/')[0]);
  const stack = [baseRel];
  let budget = 50000;
  while (stack.length && budget > 0) {
    const rel = stack.pop();
    let ents;
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch {
      if (rel && rx.test(rel)) return fs.existsSync(path.join(root, rel));
      continue;
    }
    for (const e of ents) {
      budget--;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (explicitSkip || !SKIP_DIRS.has(e.name)) stack.push(r); } else if (rx.test(r)) return true;
    }
  }
  if (wild < 0) { try { return fs.statSync(path.join(root, pattern)).isFile(); } catch { return false; } }
  return false;
}

/** Normalised keys one atlas record answers to (ids, aliases, file stem for path-like ids, class part of Class.method). */
export function recordKeys(rec) {
  const keys = new Set();
  const add = (v) => { if (typeof v === 'string' && v) keys.add(norm(v)); };
  for (const f of FIELDS) if (f !== 'method' || rec.kind === 'route') add(rec[f]);
  for (const k of rec.keys || []) add(k);
  if (typeof rec.id === 'string') {
    if (rec.id.includes('/') && /\.[cm]?[jt]sx?$/.test(rec.id)) add(path.basename(rec.id).replace(/\.[^.]+$/, ''));
    if (rec.kind === 'service' && rec.id.includes('.')) add(rec.id.split('.')[0]);
    if (rec.kind === 'route') add(rec.id.replace(/^[A-Z]+\s+/, ''));
  }
  return keys;
}

export class Resolver {
  /** @param {(shard:string)=>object[]} records records of an already built shard ([] when absent) */
  constructor(root, records) {
    this.root = root; this.records = records; this.cache = new Map();
  }

  keysOf(shard) {
    if (!this.cache.has(shard)) {
      const all = new Set();
      for (const r of this.records(shard)) for (const k of recordKeys(r)) all.add(k);
      this.cache.set(shard, all);
    }
    return this.cache.get(shard);
  }

  resolve(anchor) {
    let live;
    if (anchor.type === 'path') live = pathLive(this.root, anchor.value);
    else {
      const want = norm(anchor.value);
      const alt = anchor.type === 'route' ? [want, norm(anchor.value.replace(/^[A-Za-z]+\s+/, ''))] : [want];
      live = ANCHOR_SHARDS[anchor.type].some((s) => { const k = this.keysOf(s); return alt.some((a) => k.has(a)); });
    }
    return { ...anchor, live };
  }
}

/** Effective surface: anchored notes whose anchors are all dead are demoted to always, flagged possibly_stale. */
export function resolveNote(note, resolver) {
  const anchors = note.anchors.map((a) => resolver.resolve(a));
  const stale = note.declared === 'anchored' && !anchors.some((a) => a.live);
  return { ...note, anchors, surface: stale || note.declared === 'always' ? 'always' : 'anchored', possibly_stale: stale, file: `${posix(NOTES_DIR)}/${note.id}.md`, text: note.title };
}

const posix = (p) => p.split(path.sep).join('/');

// -- query API (CLI + hooks) -----------------------------------------------------------------------------------

/** Records of the notes shard; [] when it is not built. */
export function load(outDir) {
  try { return readShardAll(outDir, 'notes'); } catch { return []; }
}

/** False when the note's `medusa:` range excludes `version` (unknown version: only range-free notes are active). */
export function isActive(note, version) {
  if (!note.medusa) return true;
  try { return !!version && satisfies(version, note.medusa); } catch { return false; }
}

export const activeNotes = (notes, version) => notes.filter((n) => isActive(n, version));
export const byRecency = (notes) => [...notes].sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

/** {shown (newest first), held (count held back by the cap)} for SessionStart. */
export function alwaysNotes(notes, version, cap = ALWAYS_CAP) {
  const pool = byRecency(activeNotes(notes, version).filter((n) => n.surface === 'always'));
  return { shown: pool.slice(0, cap), held: Math.max(0, pool.length - cap) };
}

function matchesHit(note, rec) {
  const keys = recordKeys(rec);
  const file = String(rec.file || '');
  return note.anchors.some((a) => {
    if (a.type === 'path') return !!file && globRegex(a.value).test(file);
    if (rec.shard && !ANCHOR_SHARDS[a.type]?.includes(rec.shard)) return false;
    const want = norm(a.value);
    return keys.has(want) || (a.type === 'route' && keys.has(norm(a.value.replace(/^[A-Za-z]+\s+/, ''))));
  });
}

/** Active anchored (not demoted) notes whose anchors match one atlas hit (record + `shard`). */
export const anchoredForHit = (notes, rec, version) => activeNotes(notes, version).filter((n) => n.surface === 'anchored' && matchesHit(n, rec));

/** Active anchored notes with a `path:` glob covering a project-relative file. */
export function anchoredForPath(notes, relpath, version) {
  const rel = relpath.replace(/^\.\//, '');
  return activeNotes(notes, version).filter((n) => n.surface === 'anchored' && n.anchors.some((a) => a.type === 'path' && globRegex(a.value).test(rel)));
}

/** Notes whose slug, title, kind, anchors or body contain every word of `term`; exact slug first. */
export function searchNotes(notes, term, version, includeInactive = false) {
  const words = term.toLowerCase().split(/\s+/).filter(Boolean);
  const pool = includeInactive ? notes : activeNotes(notes, version);
  const hay = (n) => [n.id, n.title, n.kind, n.body || '', ...n.anchors.map((a) => `${a.type}:${a.value}`)].join('\n').toLowerCase();
  const t = term.trim().toLowerCase();
  return pool.filter((n) => words.every((w) => hay(n).includes(w))).sort((a, b) => (a.id !== t) - (b.id !== t) || (a.id < b.id ? -1 : 1));
}

export function formatNote(n, version) {
  const flags = [];
  if (n.possibly_stale) flags.push('possibly stale');
  if (!isActive(n, version)) flags.push(`inactive medusa ${n.medusa}`);
  return `${n.id}  [${n.kind}/${n.surface}] ${n.title}${flags.length ? `  (${flags.join(', ')})` : ''}  ${n.file}`;
}

export const lint = (root) => readNotes(root).skipped;

/** Each note once per output, first matching hit wins, max NOTE_LINES_PER_QUERY: Map<"shard\0id", note[]>. */
export function attachNotes(hits, notes, version) {
  const shown = new Map();
  const seen = new Set();
  let left = NOTE_LINES_PER_QUERY;
  for (const h of hits) {
    const fresh = anchoredForHit(notes, h, version).filter((n) => !seen.has(n.id)).slice(0, left);
    for (const n of fresh) seen.add(n.id);
    left -= fresh.length;
    if (fresh.length) shown.set(`${h.shard}\0${h.id}`, fresh);
  }
  return shown;
}
