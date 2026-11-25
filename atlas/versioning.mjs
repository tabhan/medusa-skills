// Medusa version awareness: detect the installed version, scan guidance for `medusa:` ranges, diff and applies.
// Format and policy: docs/VERSIONING.md. Ranges use atlas/semver.mjs (the same grammar as note `medusa:` ranges).
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT, resolvePkg, resolveGeneration, atlasBase } from './common.mjs';
import { parseRange, parseVersion, satisfies, RangeError_ } from './semver.mjs';

export const DEFAULT_RANGE = '>=2.0.0';
/** With an unknown project version only version-neutral ranges (no upper bound, lower bound <= this) stay active. */
export const NEUTRAL_FLOOR = [2, 0, 0];
export const ACTIVE = 'active';
export const INACTIVE = 'inactive';
export const MARKER_REL = path.join('.medusa-ai', 'version-announced.json');
const PACKAGES = ['@medusajs/medusa', '@medusajs/framework'];
const SKIP_DIRS = new Set(['.git', 'node_modules', '.medusa-ai', 'docs', 'tests', 'fixtures', '.claude-plugin']);

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

const fmt = (v) => v.join('.');
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** {version:'2.23.0'|null, source_pkg, reason, warnings} from the installed @medusajs/medusa (else @medusajs/framework). */
export function detect(project) {
  const warnings = [];
  const found = [];
  for (const name of PACKAGES) {
    const p = resolvePkg(project.backend, name) || (project.root !== project.backend ? resolvePkg(project.root, name) : null);
    if (p && p.version) found.push([name, p.version]);
  }
  if (!found.length) return { version: null, source_pkg: null, warnings, reason: `no ${PACKAGES.join(' or ')} in node_modules (run npm install)` };
  const parsed = found.map(([n, v]) => [n, v, parseVersion(v)]).filter((x) => x[2]);
  if (!parsed.length) return { version: null, source_pkg: null, warnings, reason: `unparsable version ${found[0][1]}` };
  const [name, raw, v] = parsed[0];
  for (const [n, , pv] of parsed.slice(1)) if (pv[0] !== v[0] || pv[1] !== v[1]) warnings.push(`${name} ${fmt(v)} and ${n} ${fmt(pv)} disagree on major.minor`);
  return { version: fmt(v), raw, source_pkg: name, warnings, reason: null };
}

// ---- units ----
const FM = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/;
const KV = /^\s*(medusa|topic)\s*:\s*(.*?)\s*$/;
const OPEN = /<!--\s*medusa:\s*(?:"([^"]*)"|'([^']*)')(?:\s+topic:\s*(\S+))?\s*-->/;
const CLOSE = /<!--\s*\/medusa\s*-->/;
const unquote = (v) => { v = v.trim(); return v.length >= 2 && v[0] === v[v.length - 1] && '"\''.includes(v[0]) ? v.slice(1, -1) : v; };
const splitRow = (line) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());

export class Unit {
  constructor(file, kind, start, end, range, topic) { Object.assign(this, { path: file, kind, start, end, range, topic: topic || null }); }
  get effective() { return this.range || DEFAULT_RANGE; }
  ref() { return this.kind === 'file' ? this.path : `${this.path}:${this.start}-${this.end}`; }
  toJSON(status) { return { path: this.path, kind: this.kind, lines: [this.start, this.end], medusa: this.effective, topic: this.topic, status }; }
}

/** Version-neutral: some alternative has no upper bound and a lower bound at or below the floor. */
export function isNeutral(range) {
  return parseRange(range).some((set) => {
    const lows = set.filter(([op]) => op === '>=' || op === '>' || op === '=');
    const hi = set.some(([op]) => op === '<' || op === '<=' || op === '=');
    return !hi && lows.every(([, v]) => cmp(v, NEUTRAL_FLOOR) <= 0);
  });
}

/** Classify a range for `version` (string, or null when unknown). Throws RangeError_ on a bad range. */
export function status(rangeText, version) {
  const range = rangeText || DEFAULT_RANGE;
  if (version) return satisfies(version, range) ? ACTIVE : INACTIVE;
  return isNeutral(range) ? ACTIVE : INACTIVE;
}

/** All units in one file: the file itself first, then `<!-- medusa: "R" -->` sections and table rows with a `Medusa` column. */
export function scanFile(file, warnings = []) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  let range = null, topic = null;
  const m = file.endsWith('.md') ? FM.exec(text) : null;
  for (const line of m ? m[1].split('\n') : []) {
    const kv = KV.exec(line);
    if (kv && kv[1] === 'medusa') range = unquote(kv[2]); else if (kv) topic = unquote(kv[2]);
  }
  const lines = text.split('\n');
  const units = [new Unit(file, 'file', 1, Math.max(lines.length, 1), range, topic)];
  if (!file.endsWith('.md')) return units;
  let open = null, col = null, tcol = null;
  lines.forEach((line, idx) => {
    const i = idx + 1;
    const o = OPEN.exec(line);
    if (o) {
      if (open) { warnings.push(`${file}:${i}: nested medusa section (opened at line ${open[0]}); sections cannot nest`); units.push(new Unit(file, 'section', open[0], i - 1, open[1], open[2])); }
      open = [i, o[1] ?? o[2], o[3]];
    } else if (CLOSE.test(line)) {
      if (open) units.push(new Unit(file, 'section', open[0], i, open[1], open[2]));
      else warnings.push(`${file}:${i}: <!-- /medusa --> without an opening marker`);
      open = null;
    }
    if (line.trimStart().startsWith('|')) {
      const cells = splitRow(line);
      const lowered = cells.map((c) => c.toLowerCase());
      if (col === null && lowered.includes('medusa')) { col = lowered.indexOf('medusa'); tcol = lowered.includes('topic') ? lowered.indexOf('topic') : null; }
      else if (col !== null && !/^\|?[\s:|-]+\|?$/.test(line.trim())) {
        const v = unquote((cells[col] ?? '').replace(/^`|`$/g, '')).replace(/\\\|/g, '|');
        units.push(new Unit(file, 'row', i, i, v || null, tcol !== null ? cells[tcol] : null));
      }
    } else { col = null; tcol = null; }
  });
  if (open) { warnings.push(`${file}:${open[0]}: unclosed medusa section; it runs to end of file`); units.push(new Unit(file, 'section', open[0], lines.length, open[1], open[2])); }
  return units;
}

export function walk(root, { skipDirs = SKIP_DIRS } = {}) {
  const out = [];
  const rec = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!skipDirs.has(e.name)) rec(path.join(dir, e.name)); } else if (/\.(md|ya?ml)$/.test(e.name)) out.push(path.join(dir, e.name));
    }
  };
  rec(root);
  return out;
}

/** [{unit, status}] for a file or a tree; a unit inside an inactive file is inactive. Throws on a bad range. */
export function resolve(target, version, { warnings } = {}) {
  const files = fs.statSync(target).isFile() ? [target] : walk(target);
  const out = [];
  for (const f of files) {
    let fileStatus = ACTIVE;
    for (const u of scanFile(f, warnings)) {
      let s;
      try { s = status(u.range, version); } catch (e) { if (e instanceof RangeError_) throw new RangeError_(`${u.ref()}: ${e.message}`); throw e; }
      if (u.kind === 'file') fileStatus = s; else if (fileStatus === INACTIVE) s = INACTIVE;
      out.push({ unit: u, status: s });
    }
  }
  return out;
}

export function findTopic(topic, root, version) {
  return resolve(root, version).filter((x) => x.unit.topic === topic);
}

/** {path: [[start,end] inactive spans]} for files that apply. */
export function activeFiles(target, version, warnings) {
  const files = {};
  for (const { unit: u, status: s } of resolve(target, version, { warnings })) {
    if (u.kind === 'file') { if (s !== INACTIVE) files[u.path] = []; } else if (s === INACTIVE && files[u.path]) files[u.path].push([u.start, u.end]);
  }
  return files;
}

// ---- diff ----
const HEADING = /^#{1,6}\s+(.*?)\s*#*$/;
function title(u, linesOf) {
  const lines = linesOf(u.path);
  if (u.kind === 'file') {
    if (!u.path.endsWith('.md')) return path.basename(u.path);
    const head = lines.map((l) => HEADING.exec(l)).find(Boolean);
    return (head && head[1]) || path.basename(u.path);
  }
  if (u.kind === 'row') return splitRow(lines[u.start - 1])[0].slice(0, 90);
  const head = [...lines.slice(0, u.start - 1)].reverse().map((l) => HEADING.exec(l)).find(Boolean);
  const first = lines.slice(u.start, u.end).find((l) => l.trim() && !CLOSE.test(l)) || '';
  return (head ? `${head[1]} > ` : '') + first.trim().slice(0, 70);
}

/** Units whose status differs between two versions: [{change, kind, topic, title, path, lines, medusa}]. */
export function diff(root, vFrom, vTo) {
  const cache = new Map();
  const linesOf = (p) => { if (!cache.has(p)) cache.set(p, fs.readFileSync(p, 'utf8').split('\n')); return cache.get(p); };
  const key = (u) => `${u.path}\0${u.kind}\0${u.start}`;
  const a = new Map(resolve(root, vFrom).map((x) => [key(x.unit), x]));
  const b = resolve(root, vTo);
  const flipped = new Set(b.filter(({ unit: u, status: s }) => u.kind === 'file' && (a.get(key(u))?.status ?? s) !== s).map((x) => x.unit.path));
  const rows = [];
  for (const { unit: u, status: sTo } of b) {
    const sFrom = a.get(key(u))?.status ?? sTo;
    if (sFrom === sTo || (u.kind !== 'file' && flipped.has(u.path))) continue;
    rows.push({ change: sTo === ACTIVE ? 'activates' : 'deactivates', kind: u.kind, topic: u.topic, title: title(u, linesOf), path: path.relative(root, u.path), lines: [u.start, u.end], medusa: u.effective });
  }
  return rows.sort((x, y) => x.change.localeCompare(y.change) || x.path.localeCompare(y.path) || x.lines[0] - y.lines[0]);
}

export function formatTable(rows) {
  if (!rows.length) return 'no guidance changes between these versions';
  const head = ['change', 'kind', 'topic', 'title', 'path'];
  const body = rows.map((r) => [r.change, r.kind, r.topic || '-', r.title, r.path + (r.kind === 'file' ? '' : `:${r.lines[0]}-${r.lines[1]}`)]);
  const w = head.map((_, i) => Math.max(...[head, ...body].map((x) => String(x[i]).length)));
  return [head, ...body].map((row) => row.map((c, i) => String(c).padEnd(w[i])).join('  ').trimEnd()).join('\n');
}

// ---- last-session marker (separate from the atlas manifest, which a rebuild refreshes) ----
export function readMarker(root) { const j = readJson(path.join(root, MARKER_REL)); return j && typeof j.version === 'string' ? j.version : null; }
/** Writes only into an existing .medusa-ai/ (hooks never create project files). */
export function writeMarker(root, version) {
  try {
    const p = path.join(root, MARKER_REL);
    if (!fs.existsSync(path.dirname(p))) return false;
    fs.writeFileSync(p, JSON.stringify({ version }));
    return true;
  } catch { return false; }
}

export function indexVersion(root) {
  return readJson(path.join(resolveGeneration(atlasBase(root)), 'manifest.json'))?.medusa_version || null;
}

export const GUIDANCE_ROOT = PLUGIN_ROOT;
export { parseVersion };
