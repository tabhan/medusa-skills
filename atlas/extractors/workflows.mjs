import { base } from './_util.mjs'
import { flowsPass } from './_flows.mjs'

export const NAME = 'workflows'
export const ORDER = 10
export const DEPENDS = []

export async function* extract(ctx) {
  const { workflows } = await flowsPass(ctx)
  const seen = new Set()
  for (const w of workflows) {
    const id = w.exp && w.exp !== 'default' ? w.exp : w.id
    if (!id || seen.has(`${w.origin}:${id}`)) continue
    seen.add(`${w.origin}:${id}`)
    const rec = await base(ctx, {
      kind: 'workflow', id, abs: w.abs, line: w.line, origin: w.origin, pkg: w.pkg, pkgRoot: w.pkgRoot,
      text: `workflow ${w.id ?? '?'}: ${w.stepIds.length} steps` +
        (w.hooks.length ? `, hooks ${w.hooks.join('/')}` : '') + (w.emits.length ? `, emits ${w.emits.join('/')}` : ''),
    })
    rec.wf_id = w.id
    rec.steps = w.stepIds
    rec.hooks = [...new Set(w.hooks)]
    rec.emits = w.emits
    if (w.subWorkflows.length) rec.sub_workflows = w.subWorkflows
    yield rec
  }
}
