#!/usr/bin/env node
// Stop: review gate (design 6.7). Blocks at most once, and only for ungenerated model changes.
import * as c from './lib/common.mjs';

export async function decide(payload) {
  const project = c.findProject(payload.cwd || process.cwd());
  if (!project) return null;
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
