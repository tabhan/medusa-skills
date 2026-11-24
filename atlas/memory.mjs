// Project auto-memory -> .medusa-ai/notes migration: locate the memory dir, inventory it, apply a confirmed plan.
// Shared by the hooks (detection, write block) and `medusa-atlas memory inventory|apply`.
// A memory is "global" (kept in place) only when its top-level frontmatter says `scope: global`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import { NoteError, notesDir, parseNote, splitFrontmatter, NOTES_DIR } from './notes.mjs';
import { PLUGIN_ROOT } from './common.mjs';

export const INDEX = 'MEMORY.md';
const LINK = /\]\(([^)\s]+\.md)\)/g;
export const DENY = (slug) => `Project knowledge goes to ${NOTES_DIR.split(path.sep).join('/')}/${slug}.md (frontmatter: title, kind gotcha|decision|recipe, surface always|anchored, anchors: [workflow:..|step:..|module:..|route:..|event:..|subscriber:..|link:..|path:..]; format: docs/notes.md). Auto-memory is only for cross-project preferences, which need \`scope: global\` in the frontmatter.`;

/** Claude Code's project directory name for an absolute path. */
export const slugifyPath = (p) => path.resolve(p).replace(/[^A-Za-z0-9]/g, '-');

export function memoryDirs(paths, home = os.homedir()) {
  const seen = new Set(), out = [];
  for (const p of paths.filter(Boolean)) {
    const d = path.join(home, '.claude', 'projects', slugifyPath(p), 'memory');
    if (!seen.has(d)) { seen.add(d); out.push(d); }
  }
  return out;
}

export function inside(p, dir) {
  const a = path.resolve(p), d = path.resolve(dir);
  return a === d || a.startsWith(d + path.sep);
}

export function isGlobalText(text) {
  try { return String(splitFrontmatter(text).meta.scope ?? '').trim().toLowerCase() === 'global'; } catch { return false; }
}

const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

export function memoryFiles(mdir) {
  try {
    return fs.readdirSync(mdir).filter((n) => n.endsWith('.md') && n !== INDEX && fs.statSync(path.join(mdir, n)).isFile()).sort();
  } catch { return []; }
}

/** Memory files that are not marked `scope: global`. */
export const unmigrated = (mdir) => memoryFiles(mdir).filter((n) => !isGlobalText(read(path.join(mdir, n))));

export const indexLinkTargets = (text) => [...String(text).matchAll(LINK)].map((m) => m[1]);

/** True when a Write/Edit into the memory dir only touches global content. */
export function writeAllowed(ti, tool, mdir) {
  const file = path.resolve(ti.file_path || '');
  const text = (tool === 'Write' ? ti.content : ti.new_string) || '';
  if (path.basename(file) === INDEX) return indexLinkTargets(text).every((t) => isGlobalText(read(path.join(mdir, t))));
  return isGlobalText(text) || isGlobalText(read(file));
}

// -- inventory -------------------------------------------------------------------------------------------------

function describe(text) {
  let meta = {}, body = text;
  try { ({ meta, body } = splitFrontmatter(text)); } catch { /* no frontmatter */ }
  const first = body.split('\n').map((l) => l.trim()).find(Boolean) || '';
  const nested = /^\s+type:\s*(.+)$/m.exec(text);
  return { name: String(meta.name || ''), description: String(meta.description || first).slice(0, 160), type: String(meta.type || (nested ? nested[1].trim() : '')) };
}

export function inventory(mdir) {
  return unmigrated(mdir).map((n) => { const t = read(path.join(mdir, n)); return { ...describe(t), file: n, bytes: Buffer.byteLength(t) }; });
}

/** Full table to notes/migrate/inventory.{json,md} (self-ignored); returns the short summary lines. */
export function writeInventory(root, mdir, rows) {
  const out = path.join(notesDir(root), 'migrate');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, '.gitignore'), '*\n');
  fs.writeFileSync(path.join(out, 'inventory.json'), JSON.stringify(rows, null, 1));
  const md = ['| file | name | type | description | bytes |', '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.file} | ${r.name} | ${r.type} | ${r.description.replace(/\|/g, '/').replace(/\n/g, ' ')} | ${r.bytes} |`)];
  fs.writeFileSync(path.join(out, 'inventory.md'), md.join('\n') + '\n');
  const types = {};
  for (const r of rows) types[r.type || 'untyped'] = (types[r.type || 'untyped'] || 0) + 1;
  return [`memory dir: ${mdir}`, `${rows.length} to classify; by type: ${Object.entries(types).sort().map(([k, v]) => `${k} ${v}`).join(', ')}`,
    `table: ${path.join(out, 'inventory.md')}`, `json:  ${path.join(out, 'inventory.json')}`,
    "read the table in chunks (sed -n 'A,Bp'); open a memory file only when its line is not enough"];
}

// -- apply -----------------------------------------------------------------------------------------------------

const today = () => new Date().toISOString().slice(0, 10);

export function noteText(item) {
  const anchors = item.anchors || [];
  const head = ['---', `title: ${JSON.stringify(item.title)}`, `kind: ${item.kind}`, `surface: ${item.surface}`];
  if (anchors.length) head.push(`anchors: [${anchors.map((a) => (a.includes(',') ? JSON.stringify(a) : a)).join(', ')}]`);
  if (item.medusa) head.push(`medusa: ${JSON.stringify(item.medusa)}`);
  head.push(`updated: ${item.updated || today()}`);
  return [...head, '---', String(item.body || '').trim(), ''].join('\n');
}

function markGlobal(file) {
  let text = read(file);
  if (isGlobalText(text)) return false;
  text = text.startsWith('---') ? text.replace('---\n', '---\nscope: global\n') : `---\nscope: global\n---\n${text}`;
  fs.writeFileSync(file, text);
  return true;
}

// ustar tar.gz writer (single-level names), so no external tar binary is needed.
function tarEntry(name, data) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0);
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
  h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136);
  h.write('        ', 148); h.write('0', 156); h.write('ustar\0' + '00', 257);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([h, data, pad]);
}

function backup(mdir, names) {
  const dest = path.join(os.homedir(), '.claude', 'backups');
  fs.mkdirSync(dest, { recursive: true });
  const stamp = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${process.pid}`;
  const body = [];
  for (const n of [...names, INDEX]) {
    const f = path.join(mdir, n);
    if (fs.existsSync(f)) body.push(tarEntry(n, fs.readFileSync(f)));
  }
  const buf = zlib.gzipSync(Buffer.concat([...body, Buffer.alloc(1024)]));
  for (let seq = 0; ; seq++) { // exclusive create: a backup is never overwritten
    const file = path.join(dest, `memory-${stamp}${seq ? `-${seq}` : ''}.tgz`);
    try { fs.writeFileSync(file, buf, { flag: 'wx' }); return file; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}

function rewriteIndex(mdir) {
  const file = path.join(mdir, INDEX);
  const text = read(file);
  let dropped = 0;
  if (text) {
    const keep = text.split('\n').filter((line, i, all) => {
      if (i === all.length - 1 && line === '') return true;
      const t = indexLinkTargets(line);
      if (t.length && !t.some((x) => fs.existsSync(path.join(mdir, x)))) { dropped++; return false; }
      return true;
    });
    if (dropped) fs.writeFileSync(file, keep.join('\n').replace(/\n*$/, '\n'));
  }
  return dropped;
}

function writeNote(nd, item, dry = false) {
  const slug = String(item.slug || '');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) return `bad slug '${slug}' (lowercase, digits, hyphens)`;
  try {
    const text = noteText(item);
    parseNote(slug, text);
    const file = path.join(nd, `${slug}.md`);
    if (fs.existsSync(file)) return read(file) === text ? null : `note ${slug} already exists with different content`;
    if (dry) return null;
    fs.mkdirSync(nd, { recursive: true });
    if (!fs.existsSync(path.join(nd, '.gitignore'))) fs.writeFileSync(path.join(nd, '.gitignore'), '*\n');
    fs.writeFileSync(file, text);
    return null;
  } catch (e) {
    if (e instanceof NoteError || e instanceof TypeError) return e.message;
    throw e;
  }
}

function buildShard(root) {
  const bin = path.join(PLUGIN_ROOT, 'bin', 'medusa-atlas');
  const r = spawnSync(process.execPath, [bin, 'build', '--project', root, '--shard', 'notes'], { encoding: 'utf8', timeout: 300000 });
  return r.status === 0 ? 'notes shard rebuilt' : `notes shard build failed (exit ${r.status}); run: medusa-atlas build --project ${root} --shard notes`;
}

/** Execute a confirmed plan; returns {lines, code}. Items: file, action note|delete|global, plus note fields. */
export function applyPlan(root, mdir, plan, { build = true } = {}) {
  const errors = [], deleted = [], suggestions = [];
  let written = 0, marked = 0;
  const nd = notesDir(root);
  const items = Array.isArray(plan.items) ? plan.items : [];
  const nameOf = (i) => path.basename(String(i.file || ''));
  const changes = (i) => {
    const f = path.join(mdir, nameOf(i));
    return fs.existsSync(f) && fs.statSync(f).isFile() && (i.action === 'delete' || (i.action === 'note' && writeNote(nd, i, true) === null) || (i.action === 'global' && !isGlobalText(read(f))));
  };
  const touched = items.filter(changes).map(nameOf);
  const bak = touched.length ? backup(mdir, touched) : null;
  for (const item of items) {
    const name = nameOf(item);
    const src = path.join(mdir, name);
    if (item.suggest) suggestions.push(`${name}: ${item.suggest}`);
    if (!fs.existsSync(src)) continue; // already migrated: re-running a plan is a no-op
    if (item.action === 'global') marked += markGlobal(src) ? 1 : 0;
    else if (item.action === 'delete') deleted.push(name);
    else if (item.action === 'note') {
      const err = writeNote(nd, item);
      if (err) errors.push(`${name}: ${err}`); else { written++; deleted.push(name); }
    } else errors.push(`${name}: unknown action ${JSON.stringify(item.action)}`);
  }
  for (const n of deleted) fs.rmSync(path.join(mdir, n));
  const dropped = rewriteIndex(mdir);
  const lines = [`notes written ${written}, memories deleted ${deleted.length}, marked global ${marked}, index lines dropped ${dropped}, errors ${errors.length}`,
    ...errors.slice(0, 10).map((e) => `error: ${e}`), ...suggestions.slice(0, 10).map((s) => `suggest: ${s}`)];
  if (bak) lines.push(`backup: ${bak}`);
  if (build && written) lines.push(buildShard(root));
  return { lines, code: errors.length ? 1 : 0 };
}
