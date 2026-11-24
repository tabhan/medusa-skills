#!/usr/bin/env node
// SessionStart (startup|resume) step: one line when the project's installed Medusa version changed since the last
// session, with how many guidance units (de)activate. Marker: <root>/.medusa-ai/version-announced.json, written only
// into an existing .medusa-ai/. Never touches the network. Called by sessionstart.mjs; also runnable on its own.
import * as c from './lib/common.mjs';

export async function decide(payload) {
  const project = c.findProject(payload.cwd || process.cwd());
  if (!project) return null;
  const V = await import('../atlas/versioning.mjs');
  const det = V.detect(project);
  if (!det.version) return null;
  const prev = V.readMarker(project.root);
  if (prev === det.version) return null;
  let out = null;
  if (prev) {
    const rows = V.diff(V.GUIDANCE_ROOT, prev, det.version);
    const on = rows.filter((r) => r.change === 'activates').length, off = rows.length - on;
    const idx = V.indexVersion(project.root);
    const stale = idx && idx !== det.version ? ` Atlas index was built with ${idx}: rebuild with medusa-atlas build --project ${project.root}.` : '';
    out = c.context('SessionStart', `[aaxis-medusa] Medusa version changed ${prev} -> ${det.version}: ${on} guidance unit(s) activate, ${off} deactivate (medusa-atlas version diff --from ${prev} --to ${det.version}; medusa-atlas version applies).${stale}`);
  }
  V.writeMarker(project.root, det.version);
  return out;
}

if (c.isMain(import.meta.url)) await c.run(decide);
