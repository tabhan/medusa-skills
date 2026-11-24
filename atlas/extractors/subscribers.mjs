import path from 'node:path'
import {
  base, once, walk, pkgDir, pkgJson, parseFile, lineOf, unwrap, constMap, strOf, propOf, enumMap, projectSrc, posix,
} from './_util.mjs'

export const NAME = 'subscribers'
export const ORDER = 40
export const DEPENDS = ['events']

const isSrc = (p) => /\.(ts|tsx|js|mjs)$/.test(p) && !/\.d\.ts$/.test(p) && !/\.(test|spec)\./.test(p)

/** Locate `config = {...}` (export const config / exports.config =). */
function findConfig(ts, sf) {
  let found = null
  ;(function v(n) {
    if (found) return
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'config' && n.initializer) {
      const i = unwrap(ts, n.initializer)
      if (ts.isObjectLiteralExpression(i)) found = { obj: i, node: n }
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) &&
      n.left.expression.getText(sf) === 'exports' && n.left.name.text === 'config') {
      const i = unwrap(ts, n.right)
      if (ts.isObjectLiteralExpression(i)) found = { obj: i, node: n }
    }
    ts.forEachChild(n, v)
  })(sf)
  return found
}

export function subscribersPass(ctx) {
  return once(ctx, 'subscribers', async () => {
    const ts = ctx.ts
    const enums = await enumMap(ctx)
    const out = []
    const dirs = []
    const med = pkgDir(ctx, '@medusajs/medusa')
    if (med) dirs.push({ dir: path.join(med, 'dist/subscribers'), origin: 'core', pkg: '@medusajs/medusa', pkgRoot: med })
    dirs.push({ dir: projectSrc(ctx, 'subscribers'), origin: 'project', pkg: null, pkgRoot: null })
    for (const d of dirs) {
      for (const f of walk(d.dir, isSrc)) {
        const sf = parseFile(ctx, f)
        if (!sf) continue
        const cfg = findConfig(ts, sf)
        if (!cfg) continue
        const consts = constMap(ts, sf)
        const ev = propOf(ts, cfg.obj, 'event')
        const events = []
        const dynamic = []
        const add = (n) => {
          n = unwrap(ts, n)
          const s = strOf(ts, n, consts, enums)
          if (s) events.push(s); else dynamic.push(n.getText(sf).slice(0, 80))
        }
        if (ev) {
          const e = unwrap(ts, ev)
          if (ts.isArrayLiteralExpression(e)) e.elements.forEach(add)
          else add(e)
        }
        const ctxObj = propOf(ts, cfg.obj, 'context')
        const sid = ctxObj ? strOf(ts, propOf(ts, unwrap(ts, ctxObj), 'subscriberId'), consts, enums) : null
        out.push({ abs: f, line: lineOf(sf, cfg.node), events, dynamic, subscriberId: sid, ...d })
      }
    }
    return out
  })
}

export async function* extract(ctx) {
  for (const s of await subscribersPass(ctx)) {
    const file = posix(path.relative(ctx.root, s.abs))
    const rec = await base(ctx, {
      kind: 'subscriber', id: file, abs: s.abs, line: s.line, origin: s.origin, pkg: s.pkg, pkgRoot: s.pkgRoot,
      text: `subscriber on ${s.events.join(', ') || (s.dynamic.length ? `dynamic(${s.dynamic[0]})` : '?')}${s.subscriberId ? ` (id ${s.subscriberId})` : ''}`,
    })
    rec.events = s.events
    if (s.dynamic.length) rec.dynamic_events = s.dynamic
    if (s.subscriberId) rec.subscriberId = s.subscriberId
    yield rec
  }
}
