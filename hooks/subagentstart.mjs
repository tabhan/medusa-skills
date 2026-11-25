#!/usr/bin/env node
// SubagentStart: inject the Medusa rules into subagents (design 6.3). Subagents do not inherit SessionStart context.
import * as c from './lib/common.mjs';

export async function decide(payload) {
  const project = c.findProject(payload.cwd || process.cwd());
  if (!project) return null;
  const health = await c.indexHealth(project.root);
  const text = [
    'Medusa v2 project. Before writing workflows/subscribers/links/routes/admin widgets run `medusa-atlas search <term>` (index at .medusa-ai/atlas).',
    'Rules: business logic in workflows; mutations via core-flows workflows or your own workflow, never module services from routes; extend core flows via `workflow.hooks.<hook>` + `additional_data` before writing a new workflow; import from `@medusajs/framework/*`; after a model change run `npx medusa db:generate <module>` then `db:migrate`; never edit existing migrations or node_modules.',
    'Skills: medusa-dev:building-with-medusa, aaxis-medusa:solutions; docs MCP medusa-docs.',
    c.indexLine(project.root, health, health.state === 'stale' ? 'It reindexes in the background.' : ''),
  ].join('\n');
  return c.context('SubagentStart', text.length > 1000 ? text.slice(0, 999) + '…' : text);
}

if (c.isMain(import.meta.url)) await c.run(decide);
