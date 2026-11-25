#!/usr/bin/env node
// PreToolUse Edit|Write|MultiEdit: the atlas gate (design 6.4).
import fs from 'node:fs';
import path from 'node:path';
import * as c from './lib/common.mjs';

const EXT = /^(?:src\/(?:workflows|modules|subscribers|jobs|links|api|admin)\/.+|medusa-config\.(?:ts|js|mjs|cjs))$/;
const EXCLUDED = [/(^|\/)README\.md$/i, /\.(?:test|spec)\.[cm]?[tj]sx?$/, /(^|\/)__tests__\//, /^src\/admin\/i18n\//];
const MIGRATION = /^src\/modules\/[^/]+\/migrations\/.+/;
const MODEL = /^src\/modules\/([^/]+)\/models\/.+/;

export { MODEL, MIGRATION };
export const isExtensionFile = (rel) => EXT.test(rel) && !EXCLUDED.some((r) => r.test(rel)) && !MIGRATION.test(rel);

export function newText(ti) {
  const parts = [];
  if (typeof ti.content === 'string') parts.push(ti.content);
  if (typeof ti.new_string === 'string') parts.push(ti.new_string);
  if (Array.isArray(ti.edits)) for (const e of ti.edits) if (e && typeof e.new_string === 'string') parts.push(e.new_string);
  return parts.join('\n');
}

/** Atlas search term for a path/content, as spec 6.4 step 3. */
export function suggestTerm(rel, text) {
  const ev = /["'`]([a-z][a-z_]*\.[a-z][a-z_.]*)["'`]/.exec(text);
  const stem = path.basename(rel).replace(/\.[^.]+$/, '');
  if (rel.startsWith('src/subscribers/')) return ev ? ev[1] : stem.replace(/-?(created|updated|deleted)$/, '') || stem;
  if (rel.startsWith('src/workflows/hooks/')) return stem;
  if (rel.startsWith('src/workflows/')) return stem;
  if (rel.startsWith('src/api/')) return '/' + rel.replace(/^src\/api\//, '').replace(/\/?route\.[tj]s$/, '').replace(/\[(\w+)\]/g, ':$1');
  if (rel.startsWith('src/modules/')) return rel.split('/')[2];
  if (rel.startsWith('src/links/')) return stem;
  if (rel.startsWith('src/jobs/')) return 'job';
  if (rel.startsWith('src/admin/')) return 'zone';
  return 'module';
}

const uniq = (a) => [...new Set(a)];

/** Atlas lookup terms for identifiers in the new text. */
export function identifiers(text) {
  const t = [];
  for (const m of text.matchAll(/\b([a-z]\w*Workflow)\b/g)) t.push(m[1]);
  for (const m of text.matchAll(/\.hooks\.(\w+)/g)) t.push(m[1]);
  for (const m of text.matchAll(/["'`]([a-z][a-z_]*\.(?:created|updated|deleted|[a-z_]+))["'`]/g)) if (!/\.(ts|js|json|css)$/.test(m[1])) t.push(m[1]);
  for (const m of text.matchAll(/\bModules\.([A-Z_]+)/g)) t.push(m[1].toLowerCase());
  for (const m of text.matchAll(/\b(\w+)\.linkable\.\w+/g)) t.push(m[1]);
  for (const m of text.matchAll(/["'`]([a-z_]+\.[a-z_]+\.(?:before|after))["'`]/g)) t.push(m[1]);
  return uniq(t).slice(0, 6);
}

const REMINDERS = [
  [/^src\/api\//, 'validate with zod via middlewares; call workflows, not module services, for writes.'],
  [/^src\/admin\//, 'use @medusajs/ui + defineWidgetConfig; the zone must exist (medusa-atlas zone <name>).'],
  [/^medusa-config\.(ts|js|mjs|cjs)$/, 'module registration; run `medusa-atlas build --shard modules` afterwards.'],
];

export async function decide(payload) {
  const ti = payload.tool_input || {};
  if (!ti.file_path) return null;
  const cwd = payload.cwd || process.cwd();
  const abs = path.resolve(cwd, ti.file_path);
  const real = c.realNearest(abs);
  const text = newText(ti);

  const project = c.projectFor(payload);
  if (!project) return null;

  // human-only switch: never writable by Claude into persistent config (JSON-decoded for settings*.json)
  if (c.attemptsOverrideText(abs, text, ti) || (real !== abs && c.attemptsOverrideText(real, text, ti))) {
    return c.deny(`${c.OVERRIDE_VAR} is a human-only switch: the user sets it in their own shell. Claude must not write it into ${path.basename(abs)}.`);
  }

  // every path check runs on both the lexical and the symlink-resolved path
  const forms = [...new Set([abs, real])].map((p) => c.posix(p));
  if (forms.some((p) => p.includes('/node_modules/@medusajs/'))) {
    return c.deny('Never patch node_modules/@medusajs. Extend Medusa via workflow hooks, links, subscribers or a new workflow (see aaxis-medusa:solutions, `medusa-atlas hook <term>`).');
  }

  const rels = forms.map((p) => c.posix(path.relative(project.backend, p))).filter((r) => !r.startsWith('..') && !path.isAbsolute(r));
  if (!rels.length) return null;
  const relOf = (re) => rels.find((r) => re.test(r));
  const rel = relOf(MIGRATION) || rels.find((r) => isExtensionFile(r)) || rels[rels.length - 1];

  if (MIGRATION.test(rel)) {
    if (ti.content !== undefined && !fs.existsSync(real)) {
      return c.context('PreToolUse', 'Migrations should be generated, not hand-written: run `npx medusa db:generate <module>`.');
    }
    return c.denyOrAdvise('Existing migrations are immutable. Add a new migration via `npx medusa db:generate <module>` (never edit existing ones).');
  }

  const [, state] = c.loadState(c.sessionKey(payload));
  const health = await c.indexHealth(project.root);

  if (isExtensionFile(rel)) {
    // unusable index (manifest missing/corrupt, schema mismatch, lockfile changed): answers would mislead, so deny until rebuilt
    if (health.state === 'unusable') {
      return c.denyOrAdvise(`${c.indexLine(project.root, health).replace(/\.?$/, '.')} Run it (or ask the user), then retry this edit.`);
    }
    if (!state.queried) {
      const term = suggestTerm(rel, text);
      return c.denyOrAdvise(`Query the atlas first: medusa-atlas search ${term}  (then retry this edit; one query unlocks the session). Why: extension points for ${rel} may already exist as workflow hooks/events/links.`);
    }
    const notes = [];
    let userMsg;
    if (health.state === 'stale' && !state.behind_warned) { // usable but behind: never blocks, never rebuilds here; one line per session
      c.updateState(c.sessionKey(payload), (st) => { st.behind_warned = true; });
      userMsg = `[aaxis-medusa] atlas index may be stale (${health.reasons.join(', ')}); it reindexes in the background when this turn ends.`;
      notes.push(userMsg);
    }
    const hits = [];
    for (const term of identifiers(text)) {
      if (hits.length >= 3) break;
      for (const h of await c.atlasSearch(project.root, term, 1)) { if (hits.length < 3) hits.push(c.hitLine(h)); }
    }
    if (hits.length) notes.push('atlas hits for identifiers you are writing:\n' + hits.join('\n'));
    const mm = MODEL.exec(rel);
    if (mm) notes.push(`model change in module ${mm[1]}: run \`npx medusa db:generate ${mm[1]}\` then \`db:migrate\`.`);
    for (const [re, msg] of REMINDERS) if (re.test(rel)) notes.push(msg);
    if (/from\s+["']@medusajs\/(?:medusa\/|utils["'])/.test(text)) notes.push('import from @medusajs/framework/* (and /utils via framework), not @medusajs/medusa internals or @medusajs/utils directly.');
    if (!notes.length) return null;
    const out = c.context('PreToolUse', notes.join('\n'));
    if (userMsg) out.systemMessage = userMsg;
    return out;
  }

  if (/^src\//.test(rel) && /from\s+["']@medusajs\/(?:medusa\/|utils["'])/.test(text)) {
    return c.context('PreToolUse', 'import from @medusajs/framework/*, not @medusajs/medusa internals or @medusajs/utils directly.');
  }
  return null;
}

if (c.isMain(import.meta.url)) await c.run(decide);
