#!/usr/bin/env node
// PreToolUse Bash: destructive DB / migration / node_modules / pattern-kill guard + atlas gate for shell writes (design 6.5).
// Threat model: accident-proofing. The command line is tokenized into segments (lib/shell.mjs) and every command is
// judged on its own command word and arguments; the whole string is never regexed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as c from './lib/common.mjs';
import * as sh from './lib/shell.mjs';
import { isExtensionFile, suggestTerm } from './pretooluse_edit.mjs';

const V = c.OVERRIDE_VAR;
const MSG_PROT = 'Never modify existing migrations or node_modules/@medusajs from the shell. Generate migrations with `npx medusa db:generate <module>`; extend Medusa via hooks/links/workflows.';
const MSG_SQL = 'Raw SQL mutations bypass workflows and compensation. Write data via workflows or `medusa exec src/scripts/<x>.ts`. Read-only SELECT is allowed.';
const MSG_SQL_UNVERIFIED = 'psql input that cannot be verified as read-only (piped, $(...), base64, \\i, COPY ... FROM, pg_restore --clean). Confirm with the human, or use `medusa exec`.';

const msgPatternKill = (project) => `Never kill processes by name, pattern or port (pkill, killall, fuser -k, kill $(pgrep ...), xargs kill fed from pgrep/ps/grep): the developer's live local stack runs the same command lines (medusa develop|start, next dev|start) as the throwaway stacks started in worktrees, so a pattern kill takes it down. Kill only the exact PID or process group you started and recorded (\`kill <pid>\`, \`kill -- -<pgid>\`, \`kill $(cat <pidfile>)\`), after checking \`readlink /proc/<pid>/cwd\` is your own worktree, and never the PIDs in ${posix(path.join(project.root, '.run'))}/*.pid.`;
const PID_FINDERS = new Set(['pgrep', 'pidof', 'ps', 'grep', 'egrep', 'fgrep', 'awk', 'lsof']);
const NAME_KILLERS = new Set(['pkill', 'killall', 'killall5']);
const XARGS_VALUE_FLAGS = ['-I', '-i', '-n', '-L', '-l', '-P', '-s', '-E', '-e', '-d', '-a', '--max-args', '--max-procs', '--max-lines', '--delimiter', '--arg-file', '--replace', '--eof'];

/** Does a substitution inside this segment look up PIDs by name/pattern? */
const findsPids = (seg) => seg.substSegs.some((s) => PID_FINDERS.has(sh.commandOf(s.words).name));
/** Is this segment fed, through a pipe chain, by a command that looks up PIDs by name/pattern? */
const pipedFromFinder = (seg) => { for (let p = seg.pipeFrom, i = 0; p && i < 20; p = p.pipeFrom, i++) if (PID_FINDERS.has(sh.commandOf(p.words).name)) return true; return false; };

/** True for the name killers, fuser -k, kill with a pgrep-style substitution, and xargs kill fed from pgrep/ps/grep. */
function patternKill(seg, name, args, idx) {
  if (NAME_KILLERS.has(name)) return true;
  if (sh.WRAPPERS.has(name) && seg.words.some((w, i) => i > idx && NAME_KILLERS.has(w))) return true;
  if (name === 'fuser') return args.some((a) => a === '--kill' || (/^-[A-Za-z0-9]+$/.test(a) && a.includes('k')));
  if (name === 'kill') return args.some((a) => a.includes(sh.SUBST)) && findsPids(seg);
  if (name === 'xargs') {
    const cmd = sh.positionals(args, XARGS_VALUE_FLAGS)[0];
    const c0 = cmd === undefined ? '' : sh.base(cmd);
    if (NAME_KILLERS.has(c0)) return true;
    return c0 === 'kill' && pipedFromFinder(seg);
  }
  return false;
}

const SQL_CLIENTS = new Set(['psql', 'pgcli', 'pgsql', 'usql']);
const SQL_AND_RESTORE = new Set([...SQL_CLIENTS, 'pg_restore']);
const INTERP = new Set(['jq', 'python', 'python3', 'perl', 'node', 'nodejs', 'ruby', 'php', 'deno', 'bun', 'cp', 'mv', 'install', 'dd', 'sed', 'awk', 'tee', 'sponge']);
const INLINE = new Set(['node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'ruby', 'perl', 'php']);
const INLINE_FLAGS = new Set(['-e', '-E', '-c', '-p', '--eval', '--print']);
const WRITE_VERBS = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|rmSync|rm\(|rmdir|rename(?:Sync)?|copyFile(?:Sync)?|truncate|rmtree|os\.remove|os\.unlink|write_text|write_bytes|shutil\.(?:move|copy\w*)|createWriteStream|File\.(?:write|delete)|FileUtils|open\([^)]*['"][wa+])/;
const ENV_FILE_IN_WORD = /(?:^|[/\s'"=])(?:\.env[\w.-]*|\.envrc|settings[\w.-]*\.json|\.(?:bash|zsh)rc|\.bash_profile|\.zprofile|\.zshenv|\.profile|config\.fish)(?![\w])/i;
const GLOB = /[*?[]/;
const posix = c.posix;

// ---------- paths ----------
const expandHome = (w) => (w === '~' || w.startsWith('~/') ? path.join(os.homedir(), w.slice(1)) : w);

function resolveWord(w, dir) {
  if (typeof w !== 'string' || !w || w.includes(sh.SUBST) || /\$[\w{@*#?!-]/.test(w)) return null;
  return path.resolve(dir, expandHome(w));
}

const globRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$');

/** Existing paths a glob token expands to (capped). Non-glob tokens return themselves. */
function expand(abs) {
  if (!GLOB.test(abs)) return [abs];
  let cur = [''];
  for (const part of abs.split('/').slice(1)) {
    const next = [];
    for (const b of cur) {
      if (!GLOB.test(part)) { next.push(`${b}/${part}`); continue; }
      let names = [];
      try { names = fs.readdirSync(b || '/'); } catch { /* unreadable */ }
      const re = globRe(part);
      for (const nm of names) if (re.test(nm) && (!nm.startsWith('.') || part.startsWith('.'))) next.push(`${b}/${nm}`);
    }
    cur = next.slice(0, 500);
  }
  return cur;
}

function listFiles(dir, acc = [], depth = 0) {
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 4) listFiles(p, acc, depth + 1); } else acc.push(p);
    }
  } catch { /* ignore */ }
  return acc;
}

function makeProtection(project) {
  const roots = [...new Set([project.root, project.backend])];
  const migDirs = [];
  try {
    const mods = path.join(project.backend, 'src', 'modules');
    for (const m of fs.readdirSync(mods)) {
      const d = path.join(mods, m, 'migrations');
      try { if (fs.statSync(d).isDirectory()) migDirs.push(posix(c.realNearest(d))); } catch { /* none */ }
    }
  } catch { /* no modules */ }
  const inside = (p) => {
    const q = posix(p);
    if (/(?:^|\/)node_modules\/@medusajs(?:\/|$)/.test(q)) return true;
    return roots.some((r) => (q === r || q.startsWith(r + '/')) && /(?:^|\/)migrations(?:\/|$)/.test(q.slice(r.length)));
  };
  const covers = (p) => { const q = posix(p); return migDirs.some((d) => d === q || d.startsWith(q + '/')); };
  const filesBelow = (p) => migDirs.filter((d) => d === posix(p) || d.startsWith(posix(p) + '/') || posix(p).startsWith(d + '/')).flatMap((d) => listFiles(d));
  return { inside, covers, migDirs, filesBelow };
}

/** Does the path word hit a protected location? cover: a directory that contains protected migrations also counts. */
function hits(word, dir, ctx, cover = false) {
  const abs = resolveWord(word, dir);
  if (!abs) return false;
  const cands = GLOB.test(abs) ? [abs, ...expand(abs)] : [abs];
  for (const cand of cands) for (const form of new Set([cand, c.realNearest(cand)])) {
    if (ctx.prot.inside(form)) return true;
    if (cover && ctx.prot.covers(form)) return true;
  }
  return false;
}

// ---------- SQL ----------
/** Strips comments and string/identifier literals, so keywords inside data never match. */
function sqlStrip(text) {
  let out = '';
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const ch = text[i];
    if (ch === '-' && text[i + 1] === '-') { while (i < n && text[i] !== '\n') i++; out += '\n'; continue; }
    if (ch === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); i = e < 0 ? n : e + 1; out += ' '; continue; }
    if (ch === "'") {
      const esc = /[eE]/.test(text[i - 1] || '');
      let j = i + 1;
      for (; j < n; j++) {
        if (esc && text[j] === '\\') { j++; continue; }
        if (text[j] === "'") { if (text[j + 1] === "'") { j++; continue; } break; }
      }
      out += "''"; i = j; continue;
    }
    if (ch === '"') { const e = text.indexOf('"', i + 1); out += '"x"'; i = e < 0 ? n : e; continue; }
    if (ch === '$') {
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 40));
      if (m) { const e = text.indexOf(m[0], i + m[0].length); out += "''"; i = e < 0 ? n : e + m[0].length - 1; continue; }
    }
    out += ch;
  }
  return out;
}
const SQL_MUT = /^(?:EXPLAIN\s+(?:\([^)]*\)\s*|ANALYZE\s+|VERBOSE\s+)*)?(?:INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|REINDEX|CLUSTER|MERGE|DO|CALL|COMMENT|LOCK)\b/i;
const SQL_META_ASK = /^\\(?:ir?|include(?:_relative)?)(?:\s|$)|^\\!|^\\copy\b.*\bfrom\b/i;

/** 'deny' | 'ask' | null for a piece of SQL text. */
function sqlClassify(text) {
  const stripped = sqlStrip(text);
  let verdict = null;
  const lines = [];
  for (const line of stripped.split('\n')) {
    const t = line.trim();
    if (t.startsWith('\\')) { if (SQL_META_ASK.test(t)) verdict = verdict || 'ask'; } else lines.push(line);
  }
  for (const raw of lines.join('\n').split(';')) {
    const st = raw.trim();
    if (!st) continue;
    if (SQL_MUT.test(st)) return 'deny';
    if (/^WITH\b/i.test(st) && /\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i.test(st)) return 'deny';
    if (/^COPY\b/i.test(st) && /\bFROM\b/i.test(st)) verdict = verdict || 'ask';
  }
  return verdict;
}

const readFileIn = (f, dir) => { try { return fs.readFileSync(path.resolve(dir, expandHome(f)), 'utf8'); } catch { return undefined; } };

function inspectSql(seg, name, args, idx, dir, out) {
  const words = seg.words;
  let j = -1;
  if (SQL_AND_RESTORE.has(name)) j = idx;
  else if (sh.WRAPPERS.has(name)) j = words.findIndex((w, i) => i > idx && SQL_AND_RESTORE.has(sh.base(w)));
  if (j < 0) return;
  const client = sh.base(words[j]);
  const cargs = words.slice(j + 1);
  if (client === 'pg_restore') {
    if (cargs.some((a) => /^--(?:clean|create)$|^-[cC]+$/.test(a))) out.asks.push(MSG_SQL_UNVERIFIED);
    return;
  }
  const texts = [];
  let unknown = false;
  let stdin = false;
  for (let i = 0; i < cargs.length; i++) {
    const a = cargs[i];
    let val = null, isFile = false;
    if (a === '-c' || a === '--command') val = cargs[++i];
    else if (a.startsWith('--command=')) val = a.slice(10);
    else if (/^-c.+/.test(a) && !a.startsWith('--')) val = a.slice(2);
    else if (a === '-f' || a === '--file') { val = cargs[++i]; isFile = true; }
    else if (a.startsWith('--file=')) { val = a.slice(7); isFile = true; }
    else if (/^-f.+/.test(a) && !a.startsWith('--')) { val = a.slice(2); isFile = true; }
    if (val === null || val === undefined) continue;
    if (val.includes(sh.SUBST)) { unknown = true; continue; }
    if (!isFile) { texts.push(val); continue; }
    if (val === '-') { stdin = true; continue; }
    const body = readFileIn(val, dir);
    if (body === undefined) { out.denies.push({ reason: 'psql -f / < file: cannot verify the script is read-only. Use `medusa exec` for writes, or inline SELECTs.' }); return; }
    texts.push(body);
  }
  for (const r of seg.redirs) {
    if (r.op !== '<') continue;
    const body = readFileIn(r.target, dir);
    if (body === undefined) { out.denies.push({ reason: 'psql -f / < file: cannot verify the script is read-only. Use `medusa exec` for writes, or inline SELECTs.' }); return; }
    texts.push(body);
  }
  texts.push(...seg.heredocs, ...seg.herestr);
  if (seg.pipeFrom || stdin) {
    const prod = seg.pipeFrom;
    const info = prod ? sh.commandOf(prod.words) : null;
    if (info && (info.name === 'echo' || info.name === 'printf')) texts.push(sh.positionals(info.args).join(' '), ...prod.heredocs);
    else if (info && info.name === 'cat' && (prod.heredocs.length || sh.positionals(info.args).length)) {
      texts.push(...prod.heredocs);
      for (const f of sh.positionals(info.args)) { const b = readFileIn(f, dir); if (b === undefined) unknown = true; else texts.push(b); }
    } else unknown = true;
    if (info && prod.subst) unknown = true;
  }
  let verdict = null;
  for (const t of texts) {
    const v = sqlClassify(t);
    if (v === 'deny') { out.denies.push({ reason: MSG_SQL }); return; }
    if (v === 'ask') verdict = 'ask';
  }
  if (unknown) verdict = 'ask';
  if (verdict) out.asks.push(MSG_SQL_UNVERIFIED);
}

// ---------- write / destructive targets ----------
const TARGET_VALUE_FLAGS = ['-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '-g', '--owner', '--group', '-e', '-T'];
const inPlace = (name, args) => (name === 'sed' || name === 'perl') && args.some((a) => (!a.startsWith('--') && /^-[A-Za-z]*i/.test(a)) || a.startsWith('--in-place'));

/** Words naming files this command writes, truncates, moves onto or creates (not rm / mv sources). */
function writeWords(seg, name, args, dir) {
  const t = [];
  for (const r of seg.redirs) if (['>', '>>', '>|', '&>', '&>>'].includes(r.op) && !r.target.startsWith('/dev/')) t.push(r.target);
  switch (name) {
    case 'tee': t.push(...sh.positionals(args)); break;
    case 'sed': case 'perl': {
      if (!inPlace(name, args)) break;
      const hasScript = args.some((a) => a === '-e' || a === '-E' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file'));
      const pos = sh.positionals(args, ['-e', '-E', '-f', '--expression', '--file', '-I', '-M']);
      t.push(...(hasScript ? pos : pos.slice(1)));
      break;
    }
    case 'cp': case 'install': case 'ln': case 'mv': case 'rsync': {
      const ti = args.findIndex((a) => a === '-t' || a === '--target-directory');
      const fused = args.find((a) => a.startsWith('--target-directory='));
      const pos = sh.positionals(args, TARGET_VALUE_FLAGS);
      let dest = null, srcs = [];
      if (fused) { dest = fused.split('=').slice(1).join('='); srcs = pos; }
      else if (ti >= 0 && args[ti + 1]) { dest = args[ti + 1]; srcs = pos.filter((p) => p !== dest); }
      else if (pos.length >= 2) { dest = pos[pos.length - 1]; srcs = pos.slice(0, -1); }
      if (dest === null) break;
      t.push(dest);
      const abs = resolveWord(dest, dir);
      const isDir = ti >= 0 || !!fused || dest.endsWith('/') || (abs && (() => { try { return fs.statSync(abs).isDirectory(); } catch { return false; } })());
      if (isDir) for (const sv of srcs) t.push(path.join(dest, sh.base(sv)));
      break;
    }
    case 'dd': for (const a of args) if (a.startsWith('of=')) t.push(a.slice(3)); break;
    case 'truncate': t.push(...sh.positionals(args, ['-s', '--size', '-r', '--reference'])); break;
    case 'patch': case 'ed': case 'ex': t.push(...sh.positionals(args, ['-p', '-i', '-d', '-o'])); break;
    default:
  }
  return t;
}

const hasRecursive = (args) => args.some((a) => /^-[A-Za-z]*[rRd]/.test(a) && !a.startsWith('--')) || args.includes('--recursive');

function gitSub(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree') { i++; continue; }
    if (a.startsWith('-')) continue;
    return [a, args.slice(i + 1)];
  }
  return [null, []];
}

function inspectFind(args, dir, ctx) {
  const delIdx = args.findIndex((a, i) => a === '-delete' || ((a === '-exec' || a === '-execdir' || a === '-ok') && /^(?:rm|unlink|shred|mv|truncate)$/.test(sh.base(args[i + 1] || ''))));
  if (delIdx < 0) return false;
  const starts = [];
  for (const a of args) { if (a.startsWith('-') || a === '(' || a === '!') break; starts.push(a); }
  if (!starts.length) starts.push('.');
  const names = [];
  for (let i = 0; i < args.length - 1; i++) if (args[i] === '-name' || args[i] === '-iname') names.push(args[i + 1]);
  for (const s of starts) {
    if (hits(s, dir, ctx, false)) return true;
    const abs = resolveWord(s, dir);
    if (!abs) continue;
    for (const form of new Set([abs, c.realNearest(abs)])) {
      if (!ctx.prot.covers(form)) continue;
      if (!names.length) return true;
      const res = names.map(globRe);
      if (ctx.prot.filesBelow(form).some((f) => res.some((re) => re.test(path.basename(f))))) return true;
    }
  }
  return false;
}

// ---------- the scan ----------
const newOut = () => ({ denies: [], asks: [], writes: [], migrate: false });
const inlineScripts = (args) => { const r = []; for (let i = 0; i < args.length - 1; i++) if (INLINE_FLAGS.has(args[i])) r.push(args[i + 1]); return r; };

function inspectSegment(seg, dir, ctx, out, depth) {
  const { name, args, env, idx } = sh.commandOf(seg.words);
  const segText = [...seg.words, ...seg.heredocs, ...seg.herestr, ...seg.redirs.map((r) => r.target)].join(' ');
  const flatText = c.flat(segText);
  const wr = writeWords(seg, name, args, dir);
  const wrAbs = wr.map((w) => resolveWord(w, dir)).filter(Boolean);

  // --- human-only override switch (always hard) ---
  const assigns = (list) => list.some((e) => e.startsWith(`${V}=`) || e.startsWith(`${V}+=`));
  const exporter = ['export', 'declare', 'typeset', 'readonly', 'local', 'setenv'].includes(name);
  if (assigns(env) || (exporter && assigns(args)) || seg.words.some((w) => new RegExp(`\\$\\{${V}:?[=+]`).test(w)) ||
      (wrAbs.some((p) => c.isEnvFile(p)) && flatText.includes(c.FLAT_VAR)) ||
      (INTERP.has(name) && flatText.includes(c.FLAT_VAR) && seg.words.slice(idx + 1).some((w) => ENV_FILE_IN_WORD.test(w)))) {
    out.denies.push({ hard: true, reason: `${V} is a human-only switch: the user sets it in their own shell. Claude must not set, export or write it anywhere.` });
  }
  const inlineText = INLINE.has(name) ? inlineScripts(args).join('\n') : '';
  if (wrAbs.some((p) => c.isClaudeSettings(p)) || (inlineText && /\.claude\/settings[\w.-]*\.json/.test(inlineText) && WRITE_VERBS.test(inlineText))) {
    out.denies.push({ hard: true, reason: 'Claude must not write .claude/settings*.json from Bash (hooks, permissions and the enforcement switch live there). Ask the human to make that change.' });
  }

  // --- literal `sh -c "..."` payloads ---
  if (depth < 4) for (const p of sh.shellPayloads(seg.words)) scan(p, dir, ctx, out, depth + 1);

  // --- name- or pattern-based process kills ---
  if (patternKill(seg, name, args, idx)) out.denies.push({ reason: msgPatternKill(ctx.project) });

  // --- database / volumes ---
  const reset = sh.runnerSub(seg.words, ['db:reset', 'db:drop']);
  if (reset) out.denies.push({ reason: '`medusa db:reset|db:drop` destroys the database. Ask the human to run it; use `medusa db:migrate` / seed scripts instead.' });
  if (name === 'dropdb' || (sh.WRAPPERS.has(name) && seg.words.some((w, i) => i > idx && sh.base(w) === 'dropdb'))) out.denies.push({ reason: '`dropdb` destroys the database; ask the human to run it.' });
  if (sh.runnerSub(seg.words, ['db:rollback'])) out.asks.push('`medusa db:rollback` reverts applied migrations; confirm with the human.');
  if (sh.runnerSub(seg.words, ['db:migrate'])) out.migrate = true;
  if (name === 'docker' || name === 'docker-compose' || name === 'podman' || name === 'podman-compose') {
    const w = args;
    const compose = name.endsWith('compose') || w.includes('compose');
    const volFlag = w.some((a) => a === '--volumes' || (/^-[A-Za-z]*v[A-Za-z]*$/.test(a)));
    const at = (word) => w.indexOf(word);
    if (compose && at('down') >= 0 && volFlag) out.denies.push({ reason: '`docker compose down -v` deletes the postgres/redis volumes.' });
    else if (compose && at('rm') >= 0 && w.some((a) => /^-[A-Za-z]*v[A-Za-z]*$/.test(a) || a === '--volumes')) out.denies.push({ reason: '`docker compose rm -v` deletes the containers\' volumes (postgres/redis data).' });
    else if (w[0] === 'system' && w[1] === 'prune' && w.includes('--volumes')) out.denies.push({ reason: '`docker system prune --volumes` deletes the postgres/redis data volumes.' });
    else if (at('volume') >= 0 && /^(?:rm|remove|prune)$/.test(w[at('volume') + 1] || '')) out.denies.push({ reason: '`docker volume rm|prune` can delete the postgres/redis data volumes.' });
  }
  inspectSql(seg, name, args, idx, dir, out);

  // --- protected paths ---
  let protHit = false;
  for (const w of wr) if (hits(w, dir, ctx)) protHit = true;
  if (/^(?:rm|rmdir|unlink|shred)$/.test(name)) {
    const cover = name === 'rm' && hasRecursive(args);
    for (const w of sh.positionals(args)) if (hits(w, dir, ctx, cover)) protHit = true;
  } else if (name === 'mv') {
    for (const w of sh.positionals(args, TARGET_VALUE_FLAGS)) if (hits(w, dir, ctx)) protHit = true;
  } else if (name === 'git') {
    const [sub, rest] = gitSub(args);
    if (sub === 'rm' || sub === 'clean') for (const w of sh.positionals(rest)) if (hits(w, dir, ctx, hasRecursive(rest))) protHit = true;
  } else if (name === 'find') {
    if (inspectFind(args, dir, ctx)) protHit = true;
  }
  if (inlineText && /(?:^|[^\w])migrations(?:[/'"`)\s]|$)|node_modules\/@medusajs/.test(inlineText) && WRITE_VERBS.test(inlineText)) protHit = true;
  if (protHit) out.denies.push({ reason: MSG_PROT });

  for (const w of wr) { const abs = resolveWord(w, dir); if (abs) out.writes.push({ abs, real: c.realNearest(abs), text: segText }); }
  return dir;
}

function scan(cmd, dir, ctx, out, depth = 0) {
  let cur = dir;
  for (const seg of sh.parseShell(cmd)) {
    const { name, args } = sh.commandOf(seg.words);
    if (name === 'cd' || name === 'pushd') {
      const a = sh.positionals(args)[0];
      if (a === undefined) cur = os.homedir();
      else { const abs = resolveWord(a, cur); if (abs) cur = abs; }
      continue;
    }
    inspectSegment(seg, cur, ctx, out, depth);
  }
  return out;
}

/** [verdict, reason] for the first deny/ask found, or null. Kept for tests and callers that only need the guard. */
export function inspect(cmd, cwd = process.cwd(), project = c.findProject(cwd)) {
  if (!project) return null;
  const out = scan(cmd, path.resolve(cwd), { project, prot: makeProtection(project) }, newOut());
  if (out.denies.length) return ['deny', out.denies[0].reason];
  if (out.asks.length) return ['ask', out.asks[0]];
  return null;
}

export async function decide(payload) {
  if (payload.tool_name && payload.tool_name !== 'Bash') return null;
  const cmd = (payload.tool_input || {}).command;
  if (typeof cmd !== 'string' || !cmd) return null;
  const cwd = payload.cwd || process.cwd();
  const project = c.findProject(cwd);
  if (!project) return null;
  const out = scan(cmd, path.resolve(cwd), { project, prot: makeProtection(project) }, newOut());

  const hard = out.denies.find((d) => d.hard);
  if (hard) return c.deny(hard.reason);
  if (out.denies.length || out.asks.length) {
    const deny = out.denies.length > 0;
    const reason = deny ? out.denies[0].reason : out.asks[0];
    if (c.enforcementOff()) return c.context('PreToolUse', `[advisory, ${c.OVERRIDE_VAR}=0] ${reason}`);
    return deny ? c.deny(reason) : c.ask(reason);
  }

  // atlas gate for shell writes to extension-point files (same rule as the Edit/Write gate)
  const ext = out.writes.map((w) => {
    for (const p of new Set([w.abs, w.real])) {
      const rel = posix(path.relative(project.backend, p));
      if (!rel.startsWith('..') && !path.isAbsolute(rel) && isExtensionFile(rel)) return { rel, text: w.text };
    }
    return null;
  }).filter(Boolean);
  if (ext.length) {
    const [, state] = c.loadState(c.sessionKey(payload));
    if (!state.queried && (await c.indexState(project.root)) !== 'missing') {
      const term = suggestTerm(ext[0].rel, '');
      return c.denyOrAdvise(`Query the atlas first: medusa-atlas search ${term}  (then retry; one query unlocks the session). This command writes ${ext[0].rel}, an extension-point file: it may already exist as a workflow hook/event/link.`);
    }
  }

  if (out.migrate) {
    const [, state] = c.loadState(c.sessionKey(payload));
    if (state.model_changed.length) {
      return c.context('PreToolUse', `Models changed this session in: ${state.model_changed.join(', ')}. Run \`npx medusa db:generate <module>\` before db:migrate.`);
    }
  }
  return null;
}

if (c.isMain(import.meta.url)) await c.run(decide);
