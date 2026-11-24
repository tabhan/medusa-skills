import path from 'node:path'
import {
  base, walk, pkgDir, parseFile, lineOf, unwrap, strOf, propOf, calleeName, modulesConst, linksConst, projectSrc, posix, snake,
} from './_util.mjs'

export const NAME = 'links'
export const ORDER = 30
export const DEPENDS = ['modules']

const truthy = (ts, n) => { n = n && unwrap(ts, n); return !!n && n.kind === ts.SyntaxKind.TrueKeyword }

async function* vendor(ctx) {
  const ts = ctx.ts
  const lm = pkgDir(ctx, '@medusajs/link-modules')
  if (!lm) return
  const MC = await modulesConst(ctx)
  const LC = await linksConst(ctx)
  const dir = path.join(lm, 'dist/definitions')
  for (const f of walk(dir, (p) => p.endsWith('.js') && path.basename(p) !== 'index.js')) {
    const sf = parseFile(ctx, f)
    const readonlyDir = posix(path.relative(dir, f)).startsWith('readonly/')
    const defs = []
    ;(function v(n) {
      if (ts.isObjectLiteralExpression(n) && propOf(ts, n, 'relationships') && propOf(ts, n, 'serviceName')) defs.push(n)
      ts.forEachChild(n, v)
    })(sf)
    for (const d of defs) {
      const rels = unwrap(ts, propOf(ts, d, 'relationships'))
      if (!ts.isArrayLiteralExpression(rels)) continue
      const sides = rels.elements.map((e) => {
        const o = unwrap(ts, e)
        const sn = propOf(ts, o, 'serviceName')
        const mod = strOf(ts, sn, {}, { Modules: MC }) ?? (sn && ts.isPropertyAccessExpression(unwrap(ts, sn)) ? MC[unwrap(ts, sn).name.text] : null) ?? sn?.getText(sf)
        return { mod, entity: strOf(ts, propOf(ts, o, 'entity')) ?? '?', deleteCascade: truthy(ts, propOf(ts, o, 'deleteCascade')) }
      })
      if (sides.length < 2) continue
      const sn = propOf(ts, d, 'serviceName')
      const linkName = sn && ts.isPropertyAccessExpression(unwrap(ts, sn)) ? (LC[unwrap(ts, sn).name.text] ?? unwrap(ts, sn).name.text) : strOf(ts, sn)
      const txt = d.getText(sf)
      const id = `${sides[0].mod}.${sides[0].entity}↔${sides[1].mod}.${sides[1].entity}`
      const rec = await base(ctx, {
        kind: 'link', id, abs: f, line: lineOf(sf, d), origin: 'core', pkg: '@medusajs/link-modules', pkgRoot: lm,
        text: `core link ${id}${linkName ? ` (${linkName})` : ''}`,
      })
      rec.link_name = linkName
      rec.isList = /isList:\s*true/.test(txt)
      rec.readOnly = readonlyDir || /isReadOnlyLink:\s*true/.test(txt)
      rec.deleteCascade = sides.some((s) => s.deleteCascade)
      yield rec
    }
  }
}

function importMap(ts, sf) {
  const m = {}
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || !ts.isStringLiteralLike(st.moduleSpecifier)) continue
    const spec = st.moduleSpecifier.text
    const mod = spec.replace(/\/index$/, '').split('/').pop()
    const c = st.importClause
    if (c.name) m[c.name.text] = mod
    if (c.namedBindings && ts.isNamedImports(c.namedBindings)) for (const e of c.namedBindings.elements) m[e.name.text] = mod
    if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) m[c.namedBindings.name.text] = mod
  }
  return m
}

/** X.linkable.y -> {mod, entity}; string/identifier root resolved through imports. */
function endpoint(ts, n, imports, sf, MCrev) {
  n = unwrap(ts, n)
  if (n && ts.isObjectLiteralExpression(n)) n = unwrap(ts, propOf(ts, n, 'linkable'))
  if (!n) return null
  if (ts.isPropertyAccessExpression(n)) {
    const entity = n.name.text
    const mid = unwrap(ts, n.expression)
    if (ts.isPropertyAccessExpression(mid) && mid.name.text === 'linkable') {
      const root = unwrap(ts, mid.expression)
      const rootName = ts.isIdentifier(root) ? root.text : root.getText(sf)
      let mod = imports[rootName] ?? rootName
      if (MCrev[mod]) mod = MCrev[mod]
      return { mod: snake(mod.replace(/Module$/, '')), entity }
    }
  }
  return { mod: '?', entity: n.getText(sf).slice(0, 40) }
}

async function* project(ctx) {
  const ts = ctx.ts
  const MC = await modulesConst(ctx)
  const MCrev = {}
  for (const v of Object.values(MC)) MCrev[v] = v
  for (const f of walk(projectSrc(ctx, 'links'), (p) => /\.(ts|js|mjs)$/.test(p) && !/\.d\.ts$/.test(p))) {
    const sf = parseFile(ctx, f)
    if (!sf || !sf.text.includes('defineLink')) continue
    const imports = importMap(ts, sf)
    const calls = []
    ;(function v(n) {
      if (ts.isCallExpression(n) && calleeName(ts, n) === 'defineLink') calls.push(n)
      ts.forEachChild(n, v)
    })(sf)
    for (const c of calls) {
      const a = endpoint(ts, c.arguments[0], imports, sf, MCrev)
      const b = endpoint(ts, c.arguments[1], imports, sf, MCrev)
      if (!a || !b) continue
      const opts = [c.arguments[0], c.arguments[1], c.arguments[2]].map((x) => x && unwrap(ts, x)).filter((x) => x && ts.isObjectLiteralExpression(x))
      const flag = (k) => opts.some((o) => truthy(ts, propOf(ts, o, k)))
      const id = `${a.mod}.${a.entity}↔${b.mod}.${b.entity}`
      const rec = await base(ctx, {
        kind: 'link', id, abs: f, line: lineOf(sf, c), origin: 'project', pkg: null,
        text: `project link ${id}`,
      })
      rec.isList = flag('isList')
      rec.readOnly = flag('readOnly')
      rec.deleteCascade = flag('deleteCascade')
      yield rec
    }
  }
}

export async function* extract(ctx) {
  const seen = new Set()
  for await (const r of vendor(ctx)) { if (!seen.has('c' + r.id)) { seen.add('c' + r.id); yield r } }
  for await (const r of project(ctx)) { if (!seen.has('p' + r.id + r.line + r.file)) { seen.add('p' + r.id + r.line + r.file); yield r } }
}
