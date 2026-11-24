import { base, posix } from './_util.mjs'
import path from 'node:path'
import { flowsPass } from './_flows.mjs'

export const NAME = 'hooks'
export const ORDER = 10
export const DEPENDS = []

export async function* extract(ctx) {
  const { hooks, handlers } = await flowsPass(ctx)
  const seen = new Set()
  for (const h of hooks) {
    if (!h.hook || !h.wf) continue
    const wfId = h.wf.id
    const id = `${wfId}.${h.hook}`
    if (seen.has(`${h.origin}:${id}`)) continue
    seen.add(`${h.origin}:${id}`)
    const exp = h.wf.exp
    const rec = await base(ctx, {
      kind: 'hook', id, abs: h.abs, line: h.line, origin: h.origin, pkg: h.pkg, pkgRoot: h.pkgRoot,
      text: `hook ${h.hook} of workflow ${wfId}; use ${exp ?? wfId}.hooks.${h.hook}(async (input, { container }) => {...}, compensation?)`,
    })
    rec.workflow_export = exp
    rec.hook = h.hook
    rec.wf_id = wfId
    rec.usage = `${exp ?? wfId}.hooks.${h.hook}(...)`
    rec.project_handlers = handlers
      .filter((x) => x.wfExp === exp && x.hook === h.hook)
      .map((x) => `${posix(path.relative(ctx.root, x.abs))}:${x.line}`)
    yield rec
  }
}
