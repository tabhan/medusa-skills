import path from 'node:path'
import {
  base, walk, pkgDir, parseFile, lineOf, unwrap, strOf, propOf, calleeName, projectSrc, posix,
} from './_util.mjs'

export const NAME = 'zones'
export const ORDER = 10
export const DEPENDS = []

export async function* extract(ctx) {
  const ts = ctx.ts
  const zones = new Map()
  const shared = pkgDir(ctx, '@medusajs/admin-shared')
  if (shared) {
    const abs = path.join(shared, 'dist/index.js')
    const sf = parseFile(ctx, abs)
    if (sf) {
      for (const st of sf.statements) {
        if (!ts.isVariableStatement(st)) continue
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !/_INJECTION_ZONES$/.test(d.name.text) || d.name.text === 'INJECTION_ZONES') continue
          const arr = d.initializer && unwrap(ts, d.initializer)
          if (!arr || !ts.isArrayLiteralExpression(arr)) continue
          for (const el of arr.elements) {
            if (!ts.isStringLiteralLike(el)) continue
            zones.set(el.text, {
              id: el.text, group: d.name.text.replace(/^LEGACY_/, ''), legacy: d.name.text.startsWith('LEGACY_'),
              abs, line: lineOf(sf, el), pkgRoot: shared, widgets: [],
            })
          }
        }
      }
    }
  }
  // project widgets
  const unknown = new Map()
  for (const f of walk(projectSrc(ctx, 'admin'), (p) => /\.(tsx|ts|jsx|js)$/.test(p) && !/\.d\.ts$/.test(p))) {
    const sf = parseFile(ctx, f)
    if (!sf || !sf.text.includes('defineWidgetConfig')) continue
    ;(function v(n) {
      if (ts.isCallExpression(n) && calleeName(ts, n) === 'defineWidgetConfig') {
        const o = unwrap(ts, n.arguments[0])
        const z = o && propOf(ts, o, 'zone')
        const names = []
        if (z) {
          const e = unwrap(ts, z)
          if (ts.isArrayLiteralExpression(e)) e.elements.forEach((x) => ts.isStringLiteralLike(x) && names.push(x.text))
          else if (strOf(ts, e)) names.push(strOf(ts, e))
        }
        const rel = `${posix(path.relative(ctx.root, f))}:${lineOf(sf, n)}`
        for (const name of names) {
          if (zones.has(name)) zones.get(name).widgets.push(rel)
          else {
            if (!unknown.has(name)) unknown.set(name, { id: name, group: null, unknown: true, abs: f, line: lineOf(sf, n), widgets: [] })
            unknown.get(name).widgets.push(rel)
          }
        }
      }
      ts.forEachChild(n, v)
    })(sf)
  }
  for (const z of [...zones.values(), ...unknown.values()]) {
    const rec = await base(ctx, {
      kind: 'zone', id: z.id, abs: z.abs, line: z.line, origin: z.unknown ? 'project' : 'core',
      pkg: z.unknown ? null : '@medusajs/admin-shared', pkgRoot: z.pkgRoot,
      text: z.unknown ? `UNKNOWN widget zone ${z.id} (not in admin-shared)` : `admin injection zone ${z.id}${z.legacy ? ' (legacy)' : ''} [${z.group}]` +
        (z.widgets.length ? `; ${z.widgets.length} project widget(s)` : ''),
    })
    rec.group = z.group
    if (z.legacy) rec.legacy = true
    if (z.unknown) rec.unknown_zone = true
    rec.widgets = z.widgets
    yield rec
  }
}
