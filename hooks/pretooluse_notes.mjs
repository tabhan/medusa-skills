#!/usr/bin/env node
// PreToolUse Read|Edit|Write|MultiEdit: titles of anchored project notes covering the touched file (path: globs),
// once per file per session. Silent when there are no notes or the notes shard is not built.
import path from 'node:path';
import * as c from './lib/common.mjs';

const MAX_NOTES = 5;

export async function decide(payload) {
  const ti = payload.tool_input || {};
  if (!ti.file_path) return null;
  const cwd = payload.cwd || process.cwd();
  const abs = path.resolve(cwd, ti.file_path);
  const project = c.projectFor(payload);
  if (!project) return null;
  const lib = await c.notesLib();
  if (!lib) return null;
  const { notes } = lib;
  if (!notes.noteFiles(project.root).length) return null;
  const rel = c.posix(path.relative(project.root, c.realNearest(abs)));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const sid = c.sessionKey(payload);
  const [, st] = c.loadState(sid);
  if ((st.notes_files || []).includes(rel)) return null;
  let text = null;
  let hint = false;
  const loaded = notes.load(c.atlasDir(project.root));
  if (!loaded.length) hint = !st.notes_hint;
  else {
    const hits = notes.anchoredForPath(loaded, rel, c.medusaVersion(project.root));
    if (hits.length) {
      text = 'Notes for this file: ' + hits.slice(0, MAX_NOTES).map((n) => `${n.id} - ${n.title}`).join('; ');
      if (hits.length > MAX_NOTES) text += `; +${hits.length - MAX_NOTES} more`;
      text += ' (read .medusa-ai/notes/<slug>.md)';
    }
  }
  if (hint) text = `project notes not indexed; build: medusa-atlas build --project ${project.root} --shard notes`;
  c.updateState(sid, (s) => { (s.notes_files ||= []).push(rel); if (hint) s.notes_hint = true; });
  return text ? c.context('PreToolUse', '[notes] ' + text, 800) : null;
}

if (c.isMain(import.meta.url)) await c.run(decide);
