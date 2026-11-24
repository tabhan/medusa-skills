#!/usr/bin/env node
// PostToolUse Edit|Write|MultiEdit: record that the edit actually landed (extension file touched, model changed).
// Recording happens here, not in PreToolUse, so a denied or failed edit never counts (design 6.4/6.6).
import path from 'node:path';
import * as c from './lib/common.mjs';
import { isExtensionFile, MODEL, MIGRATION } from './pretooluse_edit.mjs';

export async function decide(payload) {
  if (payload.tool_name && !/^(?:Edit|Write|MultiEdit)$/.test(payload.tool_name)) return null;
  const fp = (payload.tool_input || {}).file_path;
  if (!fp) return null;
  const project = c.projectFor(payload);
  if (!project) return null;
  const abs = path.resolve(payload.cwd || process.cwd(), fp);
  const rels = [...new Set([abs, c.realNearest(abs)])].map((p) => c.posix(path.relative(project.backend, p))).filter((r) => !r.startsWith('..') && !path.isAbsolute(r));
  const rel = rels.find((r) => isExtensionFile(r));
  if (!rel || MIGRATION.test(rel)) return null;
  const mm = MODEL.exec(rel);
  c.updateState(c.sessionKey(payload), (state) => {
    if (!state.edits.includes(rel)) state.edits.push(rel);
    if (mm && !state.model_changed.includes(mm[1])) state.model_changed.push(mm[1]);
  });
  return null;
}

if (c.isMain(import.meta.url)) await c.run(decide);
