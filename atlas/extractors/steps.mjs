import { base } from './_util.mjs'
import { flowsPass } from './_flows.mjs'

export const NAME = 'steps'
export const ORDER = 10
export const DEPENDS = []

export async function* extract(ctx) {
  const { steps } = await flowsPass(ctx)
  const seen = new Set()
  for (const s of steps) {
    if (!s.id || seen.has(`${s.origin}:${s.id}`)) continue
    seen.add(`${s.origin}:${s.id}`)
    const rec = await base(ctx, {
      kind: 'step', id: s.id, abs: s.abs, line: s.line, origin: s.origin, pkg: s.pkg, pkgRoot: s.pkgRoot,
      text: `step ${s.id}${s.exp ? ` (${s.exp})` : ''}${s.has_compensation ? ', compensated' : ''}${s.used_by?.length ? `, used by ${s.used_by.length}` : ''}`,
    })
    rec.export = s.exp
    rec.used_by = s.used_by ?? []
    rec.has_compensation = !!s.has_compensation
    yield rec
  }
}
