import fs from 'node:fs'
import path from 'node:path'
import {
  base, once, walk, pkgDir, parseFile, lineOf, unwrap, projectSrc, posix,
} from './_util.mjs'

export const NAME = 'routes'
export const ORDER = 10
export const DEPENDS = []

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

export function apiPath(rel) {
  const segs = posix(rel).split('/').slice(0, -1).filter((s) => !/^\(.*\)$/.test(s)) // (group) folders vanish
  return '/' + segs.map((s) => {
    let m
    if ((m = s.match(/^\[\.\.\.(.+)\]$/))) return `:${m[1]}*`
    if ((m = s.match(/^\[(.+)\]$/))) return `:${m[1]}`
    return s
  }).join('/')
}

function methodsOf(ts, sf) {
  const found = new Map()
  for (const st of sf.statements) {
    // export async function GET / export const GET
    if (ts.isFunctionDeclaration(st) && st.name && METHODS.has(st.name.text) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) found.set(st.name.text, lineOf(sf, st))
    if (ts.isVariableStatement(st) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && METHODS.has(d.name.text)) found.set(d.name.text, lineOf(sf, d))
    }
    if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const e of st.exportClause.elements) if (METHODS.has(e.name.text)) found.set(e.name.text, lineOf(sf, e))
    }
    // dist: exports.GET = ...
    if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression)) {
      const names = []
      let n = st.expression
      while (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        if (ts.isPropertyAccessExpression(n.left) && n.left.expression.getText(sf) === 'exports') names.push(n.left.name.text)
        n = unwrap(ts, n.right)
      }
      if (!ts.isVoidExpression(n)) for (const nm of names) if (METHODS.has(nm)) found.set(nm, lineOf(sf, st))
    }
  }
  return found
}

export function routesPass(ctx) {
  return once(ctx, 'routes', async () => {
    const ts = ctx.ts
    const out = []
    const dirs = []
    const med = pkgDir(ctx, '@medusajs/medusa')
    if (med) dirs.push({ dir: path.join(med, 'dist/api'), origin: 'core', pkg: '@medusajs/medusa', pkgRoot: med, re: /^route\.js$/ })
    dirs.push({ dir: projectSrc(ctx, 'api'), origin: 'project', pkg: null, pkgRoot: null, re: /^route\.(ts|js|mjs)$/ })
    for (const d of dirs) {
      if (!fs.existsSync(d.dir)) continue
      for (const f of walk(d.dir, (p, n) => d.re.test(n))) {
        const sf = parseFile(ctx, f)
        if (!sf) continue
        const p = apiPath(path.relative(d.dir, f))
        for (const [method, line] of methodsOf(ts, sf)) out.push({ method, path: p, abs: f, line, ...d })
      }
    }
    return out
  })
}

export async function* extract(ctx) {
  const seen = new Set()
  for (const r of await routesPass(ctx)) {
    const id = `${r.method} ${r.path}`
    if (seen.has(`${r.origin}:${id}`)) continue
    seen.add(`${r.origin}:${id}`)
    const scope = r.path.split('/')[1] || ''
    const rec = await base(ctx, {
      kind: 'route', id, abs: r.abs, line: r.line, origin: r.origin, pkg: r.pkg, pkgRoot: r.pkgRoot,
      text: `${r.origin === 'core' ? 'core' : 'project'} API route ${id} (${scope})`,
    })
    rec.method = r.method
    rec.path = r.path
    rec.scope = scope
    yield rec
  }
}
