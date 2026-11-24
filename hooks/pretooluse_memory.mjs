#!/usr/bin/env node
// PreToolUse Write|Edit|MultiEdit: deny writes into the project's own Claude auto-memory dir unless the content is
// `scope: global`; project knowledge belongs in .medusa-ai/notes/. AAXIS_MEDUSA_ENFORCE=0 (human-only) downgrades to advice.
import path from 'node:path';
import * as c from './lib/common.mjs';

const slugFor = (file) => path.basename(file, path.extname(file)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || '<slug>';

export async function decide(payload) {
  const ti = payload.tool_input || {};
  if (!ti.file_path) return null;
  const cwd = payload.cwd || process.cwd();
  const project = c.projectFor(payload) || c.findProject(cwd);
  if (!project) return null;
  const lib = await c.notesLib();
  if (!lib) return null;
  const { memory } = lib;
  const abs = path.resolve(cwd, ti.file_path);
  const forms = [...new Set([abs, c.realNearest(abs)])];
  const mdir = memory.memoryDirs([project.root, project.backend, cwd]).find((d) => forms.some((f) => memory.inside(f, d)));
  if (!mdir) return null;
  const tool = payload.tool_name === 'Write' ? 'Write' : 'Edit';
  const parts = payload.tool_name === 'MultiEdit' && Array.isArray(ti.edits) ? ti.edits.map((e) => ({ ...ti, new_string: (e && e.new_string) || '' })) : [ti];
  if (parts.every((p) => memory.writeAllowed({ ...p, file_path: abs }, tool, mdir))) return null;
  return c.denyOrAdvise(memory.DENY(slugFor(abs)));
}

if (c.isMain(import.meta.url)) await c.run(decide);
