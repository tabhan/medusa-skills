#!/usr/bin/env node
// PostToolUse + PostToolUseFailure Bash: mark atlas queries, track db:generate / db:migrate (design 6.6).
// Exit 5 (no hits) arrives as PostToolUseFailure with error "Exit code 5": it still counts as a query.
import fs from 'node:fs';
import path from 'node:path';
import * as c from './lib/common.mjs';
import * as sh from './lib/shell.mjs';

const SHARD = /^(?:workflows?|steps?|hooks?|events?|routes?|middlewares?|links?|models?|subscribers?|jobs?|zones?|modules?|services?|unsafe)$/;
const VALUE_FLAGS = ['--limit', '--project', '--shard', '-n'];
const PKG = new Set(['npx', 'pnpm', 'yarn', 'bunx', 'pnpx', 'npm']);

/** If this segment is a real atlas query (command word medusa-atlas, query subcommand AND a term) returns the term. */
export function atlasQuery(words) {
  const { name, args } = sh.commandOf(words);
  let rest = null;
  if (name === 'medusa-atlas') rest = args;
  else if (PKG.has(name)) { const i = args.findIndex((a) => sh.base(a) === 'medusa-atlas'); if (i >= 0) rest = args.slice(i + 1); }
  else if (name === 'node') { const i = args.findIndex((a) => /(?:^|\/)atlas\/cli\.mjs$/.test(a)); if (i >= 0) rest = args.slice(i + 1); }
  if (!rest) return null;
  const pos = sh.positionals(rest, VALUE_FLAGS);
  const [sub, ...more] = pos;
  if (!sub) return null;
  if (sub === 'search' || SHARD.test(sub)) return more[0] ? more.join(' ') : null;
  if (sub === 'show') return more.length >= 2 ? more.join(' ') : null; // show <shard> <id>
  return null;
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '').replace(/module$/, '');

/** Names a module answers to: its dir name plus the key it registers under (Module("blog", ...) / BLOG_MODULE = "blog"). */
export function moduleNames(backend, dirName) {
  const names = new Set([norm(dirName)]);
  const dir = path.join(backend, 'src', 'modules', dirName);
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.(?:ts|js|mjs)$/.test(f)).map((f) => path.join(dir, f)); } catch { /* none */ }
  const texts = files.map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } });
  const all = texts.join('\n');
  for (const t of texts) {
    for (const m of t.matchAll(/\bModule\(\s*(?:["'`]([^"'`]+)["'`]|([A-Za-z_$][\w$.]*))/g)) {
      if (m[1]) names.add(norm(m[1]));
      else {
        names.add(norm(m[2].split('.').pop()));
        const d = new RegExp(`\\b${m[2].split('.').pop()}\\s*=\\s*["'\`]([^"'\`]+)["'\`]`).exec(all);
        if (d) names.add(norm(d[1]));
      }
    }
  }
  try { // medusa-config: { resolve: "./src/modules/<dir>", key|... }
    const cfg = fs.readdirSync(backend).find((f) => /^medusa-config\.(?:ts|js|mjs|cjs)$/.test(f));
    const text = cfg ? fs.readFileSync(path.join(backend, cfg), 'utf8') : '';
    for (const m of text.matchAll(/(?:^|[\s,{])(?:key\s*:\s*["'`]([^"'`]+)["'`][^}]*?resolve\s*:\s*["'`][^"'`]*\/modules\/([\w-]+)|resolve\s*:\s*["'`][^"'`]*\/modules\/([\w-]+)["'`][^}]*?key\s*:\s*["'`]([^"'`]+))/g)) {
      const d = m[2] || m[3], k = m[1] || m[4];
      if (d === dirName && k) names.add(norm(k));
    }
  } catch { /* no config */ }
  return names;
}

export async function decide(payload) {
  const cmd = (payload.tool_input || {}).command;
  if (payload.tool_name && payload.tool_name !== 'Bash') return null;
  if (typeof cmd !== 'string') return null;
  const project = c.findProject(payload.cwd || process.cwd());
  if (!project) return null;
  const failure = payload.hook_event_name === 'PostToolUseFailure';
  const exit = failure ? Number((/Exit code (\d+)/.exec(String(payload.error || '')) || [])[1]) : 0;
  const segs = sh.parseShell(cmd);
  const sid = c.sessionKey(payload);

  const terms = [];
  if (exit === 0 || exit === 5) for (const s of segs) { const t = atlasQuery(s.words); if (t) terms.push(t.slice(0, 80)); }
  if (failure) {
    if (terms.length) c.updateState(sid, (st) => { st.queried = true; for (const t of terms) if (st.queries.length < 50) st.queries.push(t); });
    return null;
  }

  let gen = null;
  let migrated = false;
  let install = false;
  for (const s of segs) {
    const g = sh.runnerSub(s.words, ['db:generate']);
    if (g) gen = { mods: sh.positionals(g.rest).filter((m) => m !== 'db:generate') };
    if (sh.runnerSub(s.words, ['db:migrate'])) migrated = true;
    const { name, args } = sh.commandOf(s.words);
    if (/^(?:npm|pnpm|yarn)$/.test(name) && /^(?:i|install|add|update|upgrade|remove|uninstall)$/.test(args[0] || '')) install = true;
  }
  if (terms.length || gen || migrated) {
    c.updateState(sid, (st) => {
      if (terms.length) { st.queried = true; for (const t of terms) if (st.queries.length < 50) st.queries.push(t); }
      if (gen) {
        st.generated = true;
        if (!gen.mods.length) st.model_changed = [];
        else {
          const want = new Set(gen.mods.map(norm));
          st.model_changed = st.model_changed.filter((dirName) => ![...moduleNames(project.backend, dirName)].some((n) => want.has(n)));
        }
      }
      if (migrated) st.migrated = true;
    });
  }

  const notes = [];
  if (gen || install) {
    if (await c.indexState(project.root) === 'stale') notes.push(`atlas may be stale: medusa-atlas build --project ${project.root}`);
  }
  return notes.length ? c.context('PostToolUse', notes.join('\n')) : null;
}

if (c.isMain(import.meta.url)) await c.run(decide);
