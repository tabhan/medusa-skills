// Project notes (<root>/.medusa-ai/notes/*.md): validates frontmatter, resolves anchors against the other shards.
import * as notes from '../notes.mjs';
import { ANCHOR_SHARDS } from '../notes.mjs';

export const NAME = 'notes';

export async function* extract(ctx) {
  const { notes: parsed, skipped } = notes.readNotes(ctx.root);
  for (const [slug, reason] of skipped) ctx.warn(`note ${slug} skipped: ${reason}`);
  const resolver = new notes.Resolver(ctx.root, (shard) => { try { return ctx.shard(shard); } catch { return []; } });
  const records = parsed.map((n) => notes.resolveNote(n, resolver));
  const always = records.filter((r) => r.surface === 'always').length;
  if (always > notes.ALWAYS_CAP) ctx.warn(`${always} always-tier notes exceed the cap of ${notes.ALWAYS_CAP}; only the newest ${notes.ALWAYS_CAP} are injected at session start`);
  for (const r of records) yield r;
}

export const SHARDS = [...new Set(Object.values(ANCHOR_SHARDS).flat())];
