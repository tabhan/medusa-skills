#!/usr/bin/env node
// Stop: review gate (design 6.7) + one detached reindex of a stale-usable atlas index. Blocks at most once, only for ungenerated model changes.
import * as c from './lib/common.mjs';

/** Schedule the reindex at the end of the turn (never from a subagent); returns a systemMessage line for a failed earlier rebuild. */
async function reindex(payload, project) {
  if (payload.hook_event_name === 'SubagentStop' || payload.agent_id) return null;
  const { warning } = await c.scheduleRebuild(project.root);
  return warning ? `[aaxis-medusa] ${warning}` : null;
}

export async function decide(payload) {
  const project = c.findProject(payload.cwd || process.cwd());
  if (!project) return null;
  const warn = await reindex(payload, project);
  const out = await gate(payload, project);
  if (!warn) return out;
  return { ...(out || {}), systemMessage: [warn, out && out.systemMessage].filter(Boolean).join('\n') };
}

async function gate(payload, project) {
  const sid = c.sessionKey(payload);
  const [, state] = c.loadState(sid);
  if (!state.edits.length) return null;

  if (state.model_changed.length && !payload.stop_hook_active && !state.stop_blocked && !c.enforcementOff()) {
    c.updateState(sid, (st) => { st.stop_blocked = true; });
    return { decision: 'block', reason: `Model changed in module(s) ${state.model_changed.join(', ')} without a migration. Run \`npx medusa db:generate ${state.model_changed[0]}\` (then \`db:migrate\`) before finishing.` };
  }
  if (state.reminded_at === state.edits.length) return null;
  c.updateState(sid, (st) => { st.reminded_at = st.edits.length; });
  return { systemMessage: '[aaxis-medusa] Extension files touched: run `npm run test:integration:http` and `npx tsc --noEmit` in the backend before shipping.' };
}

if (c.isMain(import.meta.url)) await c.run(decide);
