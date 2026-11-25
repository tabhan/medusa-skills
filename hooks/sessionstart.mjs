#!/usr/bin/env node
// SessionStart (startup|resume|compact): index state + routing table (design 6.1).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as c from './lib/common.mjs';

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

/** Best-effort dependency detection; returns warning strings. */
export function missingDeps(projectRoot) {
  const warnings = [];
  const home = os.homedir();
  const settings = [path.join(home, '.claude', 'settings.json'), path.join(projectRoot, '.claude', 'settings.json'), path.join(projectRoot, '.claude', 'settings.local.json')].map(readJson);
  const plugins = settings.flatMap((s) => Object.entries((s && s.enabledPlugins) || {}).filter(([, v]) => v).map(([k]) => k));
  if (!plugins.some((k) => k.startsWith('medusa-dev'))) warnings.push('plugin medusa-dev not detected (marketplace medusajs/medusa-agent-skills)');
  const mcp = [path.join(projectRoot, '.mcp.json'), path.join(home, '.claude.json')].map(readJson);
  const hasDocs = mcp.some((m) => m && (JSON.stringify(m.mcpServers || {}).includes('docs.medusajs.com') || Object.keys(m.mcpServers || {}).includes('medusa-docs') ||
    Object.values(m.projects || {}).some((p) => JSON.stringify((p && p.mcpServers) || {}).includes('docs.medusajs.com'))));
  if (!hasDocs) warnings.push('MCP server medusa-docs not detected (claude mcp add --transport http medusa-docs https://docs.medusajs.com/mcp)');
  return warnings;
}

export async function decide(payload) {
  const project = c.findProject(payload.cwd || process.cwd());
  if (!project) return null;
  c.gcState();
  const health = await c.indexHealth(project.root);
  // stale-usable: one detached reindex (the Stop hook retries); unusable needs the exact command
  const { outcome, warning } = health.state === 'stale' ? await c.scheduleRebuild(project.root, { health }) : {};
  const note = ['started', 'running'].includes(outcome) ? `Reindexing in the background.${warning ? ' ' + warning + '.' : ''}` : warning ? `${warning}.` : '';
  const lines = [
    '[aaxis-medusa] Medusa v2 project. ' + c.indexLine(project.root, health, note),
    'Routing: backend code -> skill medusa-dev:building-with-medusa; admin UI -> building-admin-dashboard-customizations; storefront -> building-storefronts / ecommerce-storefront; API facts -> MCP medusa-docs; "what exists / which hook/event/route" -> `medusa-atlas search <term>` BEFORE grepping node_modules/@medusajs; patterns -> aaxis-medusa:solutions.',
    'Edits to src/{workflows,modules,subscribers,jobs,links,api,admin} and medusa-config are gated until one atlas query has run this session.',
  ];
  const sid = c.sessionKey(payload);
  const [, state] = c.loadState(sid);
  if (!state.warned) {
    const w = missingDeps(project.root);
    if (w.length) { lines.push('Missing dependencies: ' + w.join('; ') + '.'); c.updateState(sid, (st) => { st.warned = true; }); }
  }
  const nl = await notesLines(project);
  if (nl.length) lines.push(...nl);
  return c.context('SessionStart', lines.join('\n'), nl.length ? 6000 : undefined);
}

/** Always-tier notes (newest first, capped), a build hint when notes exist but are not indexed, the migration prompt. */
export async function notesLines(project) {
  const lib = await c.notesLib();
  if (!lib) return [];
  const { notes, memory } = lib;
  const out = [];
  const root = project.root;
  const files = notes.noteFiles(root);
  try { const b = await import(pathToFileURL(path.join(c.PLUGIN_ROOT, 'atlas', 'build.mjs')).href); await b.refreshNotes({ root, backend: project.backend, outDir: c.atlasDir(root) }); } catch { /* stay quiet */ }
  const loaded = notes.load(c.atlasDir(root));
  if (files.length && !loaded.length) out.push(`${files.length} project note(s) not indexed; build: medusa-atlas build --project ${root} --shard notes`);
  if (loaded.length) {
    const { shown, held } = notes.alwaysNotes(loaded, c.medusaVersion(root));
    if (shown.length) {
      out.push('Project notes (always-tier; body in .medusa-ai/notes/<slug>.md):');
      out.push(...shown.map((n) => `- ${n.id}: ${n.title}${n.possibly_stale ? ' (possibly stale)' : ''}`));
    }
    if (held) out.push(`${held} more always-tier notes not shown (cap ${notes.ALWAYS_CAP}): run \`medusa-atlas notes --always\`; trim or anchor some.`);
  }
  const pending = memory.memoryDirs([root, project.backend]).reduce((a, d) => a + memory.unmigrated(d).length, 0);
  if (pending) out.push(`${pending} project memories are not migrated: run /aaxis-medusa:notes-migrate`);
  return out.length ? ['[notes]', ...out] : [];
}

/** Steps that run on startup|resume only (version change, plugin update notice); everything else runs for every source. */
export const ONCE = ['./sessionstart_version.mjs', './sessionstart_update.mjs'];

export function merge(outputs) {
  const contexts = [], messages = [];
  for (const o of outputs) {
    const ctx = o && o.hookSpecificOutput && o.hookSpecificOutput.additionalContext;
    if (ctx) contexts.push(ctx);
    if (o && o.systemMessage) messages.push(o.systemMessage);
  }
  if (!contexts.length && !messages.length) return null;
  const out = {};
  if (contexts.length) out.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: contexts.join('\n') };
  if (messages.length) out.systemMessage = messages.join('\n');
  return out;
}

/** One process for the project context, the version notice and the update notice; a failing step is skipped. */
export async function dispatch(payload) {
  const outputs = [];
  const steps = [decide];
  if (!payload.source || payload.source === 'startup' || payload.source === 'resume') steps.push(...ONCE.map((f) => async (p) => (await import(f)).decide(p)));
  for (const step of steps) { try { outputs.push(await step(payload)); } catch { /* never block a session */ } }
  return merge(outputs);
}

if (c.isMain(import.meta.url)) await c.run(dispatch);
