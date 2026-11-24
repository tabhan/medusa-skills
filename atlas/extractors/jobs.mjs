import path from 'node:path'
import { base, walk, parseFile, lineOf, unwrap, constMap, strOf, propOf, projectSrc } from './_util.mjs'

export const NAME = 'jobs'
export const ORDER = 10
export const DEPENDS = []

export async function* extract(ctx) {
  const ts = ctx.ts
  for (const f of walk(projectSrc(ctx, 'jobs'), (p) => /\.(ts|js|mjs)$/.test(p) && !/\.d\.ts$|\.(test|spec)\./.test(p))) {
    const sf = parseFile(ctx, f)
    if (!sf) continue
    let cfg = null
    ;(function v(n) {
      if (cfg) return
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'config' && n.initializer) {
        const i = unwrap(ts, n.initializer)
        if (ts.isObjectLiteralExpression(i)) cfg = { obj: i, node: n }
      }
      ts.forEachChild(n, v)
    })(sf)
    if (!cfg) continue
    const consts = constMap(ts, sf)
    const name = strOf(ts, propOf(ts, cfg.obj, 'name'), consts) ?? path.basename(f).replace(/\.\w+$/, '')
    const sch = propOf(ts, cfg.obj, 'schedule')
    const schedule = sch ? (strOf(ts, sch, consts) ?? sch.getText(sf)) : null
    const noe = propOf(ts, cfg.obj, 'numberOfExecutions')
    const rec = await base(ctx, {
      kind: 'job', id: name, abs: f, line: lineOf(sf, cfg.node), origin: 'project', pkg: null,
      text: `scheduled job ${name}${schedule ? ` @ ${schedule}` : ''}${noe ? ` x${noe.getText(sf)}` : ''}`,
    })
    rec.schedule = schedule
    if (noe) rec.numberOfExecutions = Number(noe.getText(sf)) || noe.getText(sf)
    yield rec
  }
}
