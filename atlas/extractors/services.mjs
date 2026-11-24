import fs from 'node:fs'
import path from 'node:path'
import { base, walk, parseFile, lineOf, unwrap, propOf, calleeName, pluralize } from './_util.mjs'
import { modulesPass } from './modules.mjs'

export const NAME = 'services'
export const ORDER = 30
export const DEPENDS = ['modules']

const CRUD = (Model) => {
  const P = pluralize(Model)
  return [`list${P}`, `listAndCount${P}`, `retrieve${Model}`, `create${P}`, `update${P}`, `delete${P}`, `softDelete${P}`, `restore${P}`]
}

function findClass(ctx, files, name) {
  const ts = ctx.ts
  for (const f of files) {
    const sf = parseFile(ctx, f)
    if (!sf || !sf.text.includes(name)) continue
    let found = null
    ;(function v(n) {
      if (found) return
      if (ts.isClassDeclaration(n) && n.name?.text === name) found = { cls: n, sf, f }
      ts.forEachChild(n, v)
    })(sf)
    if (found) return found
  }
  return null
}

export async function* extract(ctx) {
  const ts = ctx.ts
  const seen = new Set()
  for (const m of (await modulesPass(ctx)).filter((x) => !x.provider && x.service)) {
    const roots = m.origin === 'core' ? [path.join(m.pkgRoot, 'dist')] : [path.join(m.dir, 'service.ts'), m.dir]
    const files = m.origin === 'core'
      ? walk(roots[0], (p) => p.endsWith('.js') && /services/.test(p)).sort((a, b) => (/module-service/.test(b) ? 1 : 0) - (/module-service/.test(a) ? 1 : 0))
      : walk(m.dir, (p) => /\.(ts|js)$/.test(p) && !/\.d\.ts$|migrations/.test(p))
    const hit = findClass(ctx, files, m.service)
    if (!hit) continue
    const { cls, sf, f } = hit
    // MedusaService({ Product, ... }) generated CRUD
    const models = []
    const ext = cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]
    if (ext) {
      let e = unwrap(ts, ext.expression)
      if (ts.isCallExpression(e) && calleeName(ts, e) === 'MedusaService') {
        const o = unwrap(ts, e.arguments[0])
        if (o && ts.isObjectLiteralExpression(o)) for (const p of o.properties) if (p.name) models.push(p.name.getText(sf).replace(/['"]/g, ''))
      }
    }
    const out = new Map()
    for (const model of models) for (const name of CRUD(model)) out.set(name, { generated: true, line: lineOf(sf, cls) })
    for (const mem of cls.members) {
      if (!ts.isMethodDeclaration(mem) || !mem.name || !ts.isIdentifier(mem.name)) continue
      const nm = mem.name.text
      if (nm.startsWith('_') || nm.endsWith('_') || nm === 'constructor') continue
      if (mem.modifiers?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword)) continue
      out.set(nm, { generated: false, line: lineOf(sf, mem) })
    }
    for (const [method, info] of out) {
      const id = `${m.service}.${method}`
      if (seen.has(`${m.origin}:${id}`)) continue
      seen.add(`${m.origin}:${id}`)
      const rec = await base(ctx, {
        kind: 'service', id, abs: f, line: info.line, origin: m.origin, pkg: m.pkg, pkgRoot: m.pkgRoot,
        text: `${m.key} module service method ${method}${info.generated ? ' (generated CRUD)' : ''}`,
      })
      rec.module = m.key
      rec.method = method
      rec.generated = info.generated
      yield rec
    }
  }
}
