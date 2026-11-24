// Shared helpers for the extractors (owned by WP-A2). Not an extractor itself.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const SKIP_DIRS = new Set(['node_modules', '.git', '__tests__', '__mocks__'])
const memo = new WeakMap()

/** Memoise an async computation per ctx object (shared parse passes). */
export function once(ctx, key, fn) {
  let m = memo.get(ctx)
  if (!m) memo.set(ctx, (m = new Map()))
  if (!m.has(key)) m.set(key, Promise.resolve().then(fn))
  return m.get(key)
}

export function walk(dir, test, out = []) {
  let ents
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  ents.sort((a, b) => (a.name < b.name ? -1 : 1))
  for (const e of ents) {
    if (SKIP_DIRS.has(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, test, out)
    else if (test(p, e.name)) out.push(p)
  }
  return out
}

export const posix = (p) => p.split(path.sep).join('/')

export function pkgDir(ctx, name) {
  try {
    const r = ctx.resolvePkg?.(name)
    if (r && typeof r === 'object' && r.dir) return r.dir // A1: {name, version, dir, pkg}
    if (r && typeof r === 'string') return fs.existsSync(path.join(r, 'package.json')) ? r : path.dirname(r)
  } catch { /* fall through */ }
  try {
    const req = createRequire(path.join(ctx.backend || ctx.root, 'package.json'))
    return path.dirname(req.resolve(`${name}/package.json`))
  } catch { /* exports map may hide package.json: walk node_modules upward */ }
  let d = path.resolve(ctx.backend || ctx.root)
  for (;;) {
    const c = path.join(d, 'node_modules', name)
    if (fs.existsSync(path.join(c, 'package.json'))) return c
    const up = path.dirname(d)
    if (up === d) return null
    d = up
  }
}

export function pkgJson(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) } catch { return {} }
}

/** Every installed @medusajs/* package dir (resolved through ctx). */
export function medusaPkgs(ctx) {
  const roots = new Set()
  const seen = new Map()
  const probe = pkgDir(ctx, '@medusajs/utils') || pkgDir(ctx, '@medusajs/medusa') || pkgDir(ctx, '@medusajs/framework')
  if (probe) roots.add(path.dirname(probe))
  for (const base of [ctx.backend, ctx.root]) {
    if (base) roots.add(path.join(base, 'node_modules', '@medusajs'))
  }
  for (const r of roots) {
    let ents = []
    try { ents = fs.readdirSync(r) } catch { continue }
    for (const n of ents.sort()) {
      const d = path.join(r, n)
      if (!seen.has(n) && fs.existsSync(path.join(d, 'package.json'))) seen.set(n, d)
    }
  }
  return [...seen].map(([n, dir]) => ({ short: n, name: `@medusajs/${n}`, dir }))
}

export function parseFile(ctx, file) {
  let m = memo.get(ctx)
  if (!m) memo.set(ctx, (m = new Map()))
  const key = `sf:${file}`
  if (m.has(key)) return m.get(key)
  const ts = ctx.ts
  let sf = null
  try {
    const c = ctx.parsed?.(file) // A1 shared cache: Parsed {sf,...}; tolerate a bare SourceFile
    const cand = c && c.sf ? c.sf : c
    if (cand && cand.statements && (cand.statements.length === 0 || cand.statements[0].parent)) sf = cand
  } catch { /* parse ourselves */ }
  if (!sf) {
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { m.set(key, null); return null }
    const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
    sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  }
  m.set(key, sf)
  return sf
}

export const lineOf = (sf, n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1

export function unwrap(ts, n) {
  while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression?.(n) ||
    ts.isNonNullExpression(n) || ts.isTypeAssertionExpression?.(n))) n = n.expression
  return n
}

/** Name of the called function: handles (0, x.fn)(), x.fn(), fn(). */
export function calleeName(ts, call) {
  let e = unwrap(ts, call.expression)
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.CommaToken) e = unwrap(ts, e.right)
  if (ts.isPropertyAccessExpression(e)) return e.name.text
  if (ts.isIdentifier(e)) return e.text
  return null
}

export function propOf(ts, obj, name) {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return null
  for (const p of obj.properties) {
    if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === name) {
      if (ts.isPropertyAssignment(p)) return p.initializer
      if (ts.isShorthandPropertyAssignment(p)) return p.name
      return p
    }
  }
  return null
}

export const hasProp = (ts, obj, name) => !!propOf(ts, obj, name)

/** String constants of a file: `const x = "a"`, `exports.X = "a"`. */
export function constMap(ts, sf) {
  const c = {}
  ;(function v(n) {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) &&
      ts.isStringLiteralLike(n.right)) c[n.left.name.text] = n.right.text
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name)) {
      const i = unwrap(ts, n.initializer)
      if (ts.isStringLiteralLike(i)) c[n.name.text] = i.text
    }
    ts.forEachChild(n, v)
  })(sf)
  return c
}

/** Resolve a node to a string (literal, const, enum member via `enums`), else null. */
export function strOf(ts, node, consts = {}, enums = {}) {
  node = unwrap(ts, node)
  if (!node) return null
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isIdentifier(node)) return consts[node.text] ?? null
  if (ts.isPropertyAccessExpression(node)) {
    const o = unwrap(ts, node.expression)
    if (ts.isPropertyAccessExpression(o) || ts.isIdentifier(o)) {
      const en = ts.isPropertyAccessExpression(o) ? o.name.text : o.text
      if (enums[en]?.[node.name.text] != null) return enums[en][node.name.text]
    }
    if (ts.isIdentifier(o) && o.text === 'exports') return consts[node.name.text] ?? null
    return consts[node.name.text] ?? null
  }
  if (ts.isNoSubstitutionTemplateLiteral?.(node)) return node.text
  return null
}

/** Export name of the expression `n` (exports.X = n / const X = n / export default). */
export function exportNameOf(ts, n) {
  let p = n.parent
  while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression?.(p))) p = p.parent
  if (!p) return null
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    if (ts.isPropertyAccessExpression(p.left)) return p.left.name.text
    if (ts.isIdentifier(p.left)) return p.left.text
  }
  if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text
  if (ts.isExportAssignment(p)) return 'default'
  return null
}

/**
 * Event constant objects from @medusajs/utils: core-flows/events.js (`exports.X = {A:"a"}`) and
 * payment/webhook.js (TS enum IIFE `X["A"] = "a"`). enums.X = {A:"a"}; enums["__lines:X"] = {A:{file,line}}.
 */
export function eventEnums(ctx) {
  return once(ctx, 'event-enums', () => {
    const ts = ctx.ts
    const enums = {}
    const utils = pkgDir(ctx, '@medusajs/utils')
    if (!utils) return { enums, file: null, sf: null, pkgRoot: null }
    const files = ['dist/core-flows/events.js', 'dist/payment/webhook.js'].map((f) => path.join(utils, f))
    for (const file of files) {
      const sf = parseFile(ctx, file)
      if (!sf) continue
      const put = (en, k, v, node) => {
        ;(enums[en] ??= {})[k] = v
        ;(enums[`__lines:${en}`] ??= {})[k] = { file, line: lineOf(sf, node) }
      }
      ;(function v(n) {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          if (ts.isPropertyAccessExpression(n.left) && n.left.expression.getText(sf) === 'exports' && ts.isObjectLiteralExpression(n.right)) {
            for (const p of n.right.properties) if (ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer)) put(n.left.name.text, p.name.getText(sf), p.initializer.text, p)
          }
          if (ts.isElementAccessExpression(n.left) && ts.isIdentifier(n.left.expression) && ts.isStringLiteralLike(n.left.argumentExpression) &&
            ts.isStringLiteralLike(n.right) && /Events?$/.test(n.left.expression.text)) put(n.left.expression.text, n.left.argumentExpression.text, n.right.text, n)
        }
        ts.forEachChild(n, v)
      })(sf)
    }
    return { enums, pkgRoot: utils }
  })
}

export async function enumMap(ctx) {
  const { enums } = await eventEnums(ctx)
  const out = {}
  for (const [k, v] of Object.entries(enums)) if (!k.startsWith('__lines:')) out[k] = v
  return out
}

/** `Modules` constant: CART -> "cart". */
export function modulesConst(ctx) {
  return once(ctx, 'modules-const', () => {
    const ts = ctx.ts
    const map = {}
    const utils = pkgDir(ctx, '@medusajs/utils')
    const sf = utils && parseFile(ctx, path.join(utils, 'dist/modules-sdk/definition.js'))
    if (!sf) return map
    ;(function v(n) {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) &&
        n.left.name.text === 'Modules' && ts.isObjectLiteralExpression(n.right)) {
        for (const p of n.right.properties) if (ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer)) map[p.name.getText(sf)] = p.initializer.text
      }
      ts.forEachChild(n, v)
    })(sf)
    return map
  })
}

/** `LINKS` constant: CartPromotion -> "cart_promotion" (best effort). */
export function linksConst(ctx) {
  return once(ctx, 'links-const', () => {
    const ts = ctx.ts
    const map = {}
    const utils = pkgDir(ctx, '@medusajs/utils')
    if (!utils) return map
    for (const f of walk(path.join(utils, 'dist/modules-sdk'), (p) => p.endsWith('.js'))) {
      const sf = parseFile(ctx, f)
      ;(function v(n) {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) &&
          n.left.name.text === 'LINKS' && ts.isObjectLiteralExpression(n.right)) {
          for (const p of n.right.properties) {
            if (!ts.isPropertyAssignment(p)) continue
            const i = unwrap(ts, p.initializer)
            if (ts.isStringLiteralLike(i)) map[p.name.getText(sf)] = i.text
            else if (ts.isCallExpression(i) && i.arguments[0] && ts.isStringLiteralLike(i.arguments[0])) map[p.name.getText(sf)] = i.arguments[0].text
          }
        }
        ts.forEachChild(n, v)
      })(sf)
    }
    return map
  })
}

let srcmapMod
async function srcmap() {
  if (srcmapMod === undefined) {
    try { srcmapMod = await import('../srcmap.mjs') } catch { srcmapMod = null }
  }
  return srcmapMod
}

/** Build the common record fields for a vendor (dist) or project record. */
export async function base(ctx, { kind, id, text, abs, line, origin, pkg, pkgRoot }) {
  const file = posix(path.relative(ctx.root, abs))
  const rec = { id, kind, text, file, line, origin, pkg: pkg ?? null }
  if (origin === 'core') {
    if (pkgRoot) rec.loc = `${posix(path.relative(pkgRoot, abs))}:${line}`
    try {
      let r = null
      if (typeof ctx.resolveSrc === 'function') r = await ctx.resolveSrc(abs, line)
      else { const m = await srcmap(); r = m?.resolveSrc ? await m.resolveSrc(abs, line) : null }
      if (r) {
        if (r.loc) rec.loc = r.loc
        rec.src = r.src ?? null
        rec.src_on_disk = r.src_on_disk ?? false
        if (r.gh) rec.gh = r.gh
      }
    } catch { /* srcmap is best-effort */ }
  } else {
    rec.src = `${file}:${line}`
  }
  return rec
}

export const projectSrc = (ctx, ...sub) => path.join(ctx.backend || ctx.root, 'src', ...sub)

export function isExported(ts, node) {
  return !!(ts.getCombinedModifierFlags?.(node) & ts.ModifierFlags.Export) ||
    !!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
}

const PLURAL_ES = /(s|x|z|ch|sh)$/
export function pluralize(w) {
  if (/[^aeiou]y$/.test(w)) return w.slice(0, -1) + 'ies'
  if (PLURAL_ES.test(w)) return w + 'es'
  return w + 's'
}
export const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase()
