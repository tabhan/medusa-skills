import fs from 'node:fs'
import path from 'node:path'
import { base, walk, pkgDir, parseFile, lineOf, unwrap, propOf, calleeName, projectSrc } from './_util.mjs'

export const NAME = 'middlewares'
export const ORDER = 10
export const DEPENDS = []

function elemName(ts, e, sf) {
  e = unwrap(ts, e)
  if (ts.isSpreadElement(e)) return `...${e.expression.getText(sf).slice(0, 40)}`
  if (ts.isCallExpression(e)) {
    const k = calleeName(ts, e)
    return k ? `${k}()` : e.getText(sf).slice(0, 40)
  }
  if (ts.isIdentifier(e)) return e.text
  if (ts.isPropertyAccessExpression(e)) return e.name.text
  return e.getText(sf).slice(0, 40)
}

function* routeConfigs(ts, sf) {
  const out = []
  ;(function v(n) {
    if (ts.isObjectLiteralExpression(n) && propOf(ts, n, 'matcher')) out.push(n)
    ts.forEachChild(n, v)
  })(sf)
  yield* out
}

export async function* extract(ctx) {
  const ts = ctx.ts
  const targets = []
  const med = pkgDir(ctx, '@medusajs/medusa')
  if (med) {
    for (const f of walk(path.join(med, 'dist/api'), (p, n) => n === 'middlewares.js')) targets.push({ f, origin: 'core', pkg: '@medusajs/medusa', pkgRoot: med })
  }
  const proj = ['middlewares.ts', 'middlewares.js', 'middlewares.mjs'].map((n) => path.join(projectSrc(ctx, 'api'), n)).find((c) => fs.existsSync(c))
  if (proj) targets.push({ f: proj, origin: 'project', pkg: null, pkgRoot: null })
  const seen = new Set()
  for (const t of targets) {
    const sf = parseFile(ctx, t.f)
    if (!sf) continue
    for (const o of routeConfigs(ts, sf)) {
      const m = unwrap(ts, propOf(ts, o, 'matcher'))
      const matcher = ts.isStringLiteralLike(m) || ts.isNoSubstitutionTemplateLiteral?.(m) ? m.text : m.getText(sf)
      const meth = propOf(ts, o, 'method') && unwrap(ts, propOf(ts, o, 'method'))
      const methods = !meth ? [] : ts.isArrayLiteralExpression(meth)
        ? meth.elements.map((e) => (ts.isStringLiteralLike(e) ? e.text : e.getText(sf)))
        : [ts.isStringLiteralLike(meth) ? meth.text : meth.getText(sf)]
      const mw = propOf(ts, o, 'middlewares') && unwrap(ts, propOf(ts, o, 'middlewares'))
      const names = mw && ts.isArrayLiteralExpression(mw) ? mw.elements.map((e) => elemName(ts, e, sf)) : []
      const id = `${matcher}${methods.length ? ' ' + methods.join(',') : ''}`
      const line = lineOf(sf, o)
      const key = `${t.origin}:${id}:${t.f}:${line}`
      if (seen.has(key)) continue
      seen.add(key)
      const rec = await base(ctx, {
        kind: 'middleware', id, abs: t.f, line, origin: t.origin, pkg: t.pkg, pkgRoot: t.pkgRoot,
        text: `middlewares for ${matcher}${methods.length ? ` [${methods.join(',')}]` : ''}: ${names.slice(0, 5).join(', ') || '(none)'}`,
      })
      rec.matcher = matcher
      rec.method = methods
      rec.middlewares = names
      const bp = propOf(ts, o, 'bodyParser')
      if (bp) rec.bodyParser = bp.getText(sf).slice(0, 80)
      rec.additionalDataValidator = !!propOf(ts, o, 'additionalDataValidator') || names.some((x) => /AdditionalData|additional_data/i.test(x))
      yield rec
    }
  }
}
