#!/usr/bin/env node
// SessionStart (startup|resume|compact): index state + routing table (design 6.1).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  const idx = await c.indexState(project.root);
  const lines = [
    '[aaxis-medusa] Medusa v2 project. ' + c.indexLine(project.root, idx),
    'Routing: backend code -> skill medusa-dev:building-with-medusa; admin UI -> building-admin-dashboard-customizations; storefront -> building-storefronts / ecommerce-storefront; API facts -> MCP medusa-docs; "what exists / which hook/event/route" -> `medusa-atlas search <term>` BEFORE grepping node_modules/@medusajs; patterns -> aaxis-medusa:solutions.',
    'Edits to src/{workflows,modules,subscribers,jobs,links,api,admin} and medusa-config are gated until one atlas query has run this session.',
  ];
  const sid = c.sessionKey(payload);
  const [, state] = c.loadState(sid);
  if (!state.warned) {
    const w = missingDeps(project.root);
    if (w.length) { lines.push('Missing dependencies: ' + w.join('; ') + '.'); c.updateState(sid, (st) => { st.warned = true; }); }
  }
  return c.context('SessionStart', lines.join('\n'));
}

if (c.isMain(import.meta.url)) await c.run(decide);
