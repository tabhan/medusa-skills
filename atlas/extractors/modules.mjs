import fs from 'node:fs'
import path from 'node:path'
import {
  base, once, walk, medusaPkgs, pkgJson, parseFile, lineOf, unwrap, constMap, strOf, propOf, calleeName,
  modulesConst, projectSrc, posix,
} from './_util.mjs'

export const NAME = 'modules'
export const ORDER = 10
export const DEPENDS = []

function lastIdent(ts, n) {
  n = n && unwrap(ts, n)
  if (!n) return null
  if (ts.isIdentifier(n)) return n.text
  if (ts.isPropertyAccessExpression(n)) return n.name.text
  return null
}

function importedConsts(ctx, sf, file) {
  // `import { X } from "./constants"` -> string consts of that file
  const ts = ctx.ts
  const out = {}
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteralLike(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith('.')) continue
    const base0 = path.resolve(path.dirname(file), st.moduleSpecifier.text)
    const cand = [base0 + '.ts', base0 + '.js', path.join(base0, 'index.ts')].find((c) => fs.existsSync(c))
    if (!cand) continue
    const sf2 = parseFile(ctx, cand)
    if (sf2) Object.assign(out, constMap(ts, sf2))
  }
  return out
}

function configModules(ctx) {
  const ts = ctx.ts
  const out = []
  for (const n of ['medusa-config.ts', 'medusa-config.js', 'medusa-config.mjs']) {
    const f = path.join(ctx.backend || ctx.root, n)
    if (!fs.existsSync(f)) continue
    const sf = parseFile(ctx, f)
    ;(function v(x) {
      if (ts.isPropertyAssignment(x) && x.name.getText(sf).replace(/['"]/g, '') === 'modules') {
        const arr = unwrap(ts, x.initializer)
        if (ts.isArrayLiteralExpression(arr)) {
          for (const el of arr.elements) {
            const o = unwrap(ts, el)
            if (!ts.isObjectLiteralExpression(o)) continue
            out.push({ resolve: strOf(ts, propOf(ts, o, 'resolve')), key: strOf(ts, propOf(ts, o, 'key')) })
          }
        }
      }
      ts.forEachChild(x, v)
    })(sf)
  }
  return out
}

export function modulesPass(ctx) {
  return once(ctx, 'modules', async () => {
    const ts = ctx.ts
    const MC = await modulesConst(ctx)
    const cfg = configModules(ctx)
    const out = []
    const callsIn = (file, onCall) => {
      const sf = parseFile(ctx, file)
      if (!sf) return
      ;(function v(n) {
        if (ts.isCallExpression(n)) {
          const k = calleeName(ts, n)
          if (k === 'Module' || k === 'ModuleProvider') onCall(n, k, sf)
        }
        ts.forEachChild(n, v)
      })(sf)
    }
    for (const p of medusaPkgs(ctx)) {
      const f = path.join(p.dir, 'dist/index.js')
      if (!fs.existsSync(f)) continue
      const text = fs.readFileSync(f, 'utf8')
      if (!/Module\)?\(|ModuleProvider\)?\(/.test(text)) continue
      callsIn(f, (n, k, sf) => {
        const a0 = unwrap(ts, n.arguments[0])
        const key = strOf(ts, a0, {}, { Modules: MC }) ?? (a0 && ts.isPropertyAccessExpression(a0) ? MC[a0.name.text] : null)
        if (!key) return
        const o = unwrap(ts, n.arguments[1])
        const svc = lastIdent(ts, propOf(ts, o, 'service'))
        const svcs = propOf(ts, o, 'services')
        const provider = k === 'ModuleProvider'
        out.push({
          key, provider, pkg: p.name, short: p.short, pkgRoot: p.dir, abs: f, line: lineOf(sf, n), origin: 'core',
          service: svc, services: svcs && ts.isArrayLiteralExpression(unwrap(ts, svcs)) ? unwrap(ts, svcs).elements.map((e) => lastIdent(ts, e)).filter(Boolean) : [],
          version: pkgJson(p.dir).version, custom: false,
          registered_in_config: cfg.some((c) => c.resolve === p.name || c.resolve === `@medusajs/medusa/${p.short}` || c.key === key),
        })
      })
    }
    const modDir = projectSrc(ctx, 'modules')
    if (fs.existsSync(modDir)) {
      for (const d of fs.readdirSync(modDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
        const f = ['index.ts', 'index.js'].map((n) => path.join(modDir, d, n)).find((c) => fs.existsSync(c))
        if (!f) continue
        const sf0 = parseFile(ctx, f)
        const consts = { ...importedConsts(ctx, sf0, f), ...constMap(ts, sf0) }
        let hit = false
        callsIn(f, (n, k, sf) => {
          hit = true
          const key = strOf(ts, n.arguments[0], consts) ?? d
          const o = unwrap(ts, n.arguments[1])
          out.push({
            key, provider: k === 'ModuleProvider', pkg: null, short: d, pkgRoot: null, abs: f, line: lineOf(sf, n), origin: 'project',
            service: lastIdent(ts, propOf(ts, o, 'service')), services: [], custom: true, dir: path.join(modDir, d),
            registered_in_config: cfg.some((c) => c.resolve && new RegExp(`(^|/)modules/${d}$`).test(c.resolve.replace(/\/index(\.\w+)?$/, ''))),
          })
        })
        void hit
      }
    }
    return out
  })
}

export async function* extract(ctx) {
  const seen = new Set()
  for (const m of await modulesPass(ctx)) {
    const id = m.provider ? `${m.key}:${m.short}` : m.key
    if (seen.has(`${m.origin}:${id}`)) continue
    seen.add(`${m.origin}:${id}`)
    const rec = await base(ctx, {
      kind: 'module', id, abs: m.abs, line: m.line, origin: m.origin, pkg: m.pkg, pkgRoot: m.pkgRoot,
      text: `${m.custom ? 'custom ' : ''}${m.provider ? 'provider ' : ''}module ${m.key}` +
        (m.service ? ` (${m.service})` : '') + (m.pkg ? ` from ${m.pkg}` : '') + (m.registered_in_config ? '; registered in medusa-config' : ''),
    })
    rec.module = m.key
    rec.resolve = m.pkg ?? `./src/modules/${m.short}`
    rec.registered_in_config = m.registered_in_config
    rec.custom = m.custom
    if (m.provider) rec.provider = true
    if (m.service) rec.service = m.service
    yield rec
  }
}
