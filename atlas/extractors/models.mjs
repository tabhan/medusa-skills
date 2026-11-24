import fs from 'node:fs'
import path from 'node:path'
import { base, walk, parseFile, lineOf, unwrap, strOf, propOf, calleeName, snake } from './_util.mjs'
import { modulesPass } from './modules.mjs'

export const NAME = 'models'
export const ORDER = 30
export const DEPENDS = ['modules']

const RELATIONS = new Set(['hasOne', 'hasMany', 'belongsTo', 'manyToMany', 'hasOneWithFK'])

/** model.text().nullable() -> {type:'text', mods:['nullable'], call}; null if not a model.* chain. */
export function chainOf(ts, e) {
  let cur = unwrap(ts, e)
  const mods = []
  while (cur && ts.isCallExpression(cur)) {
    const callee = unwrap(ts, cur.expression)
    if (!ts.isPropertyAccessExpression(callee)) return null
    const inner = unwrap(ts, callee.expression)
    if (ts.isCallExpression(inner)) { mods.unshift(callee.name.text); cur = inner } else return { type: callee.name.text, mods, call: cur }
  }
  return null
}

function targetOf(ts, call, reqs = {}) {
  const a = call.arguments[0] && unwrap(ts, call.arguments[0])
  if (!a || !(ts.isArrowFunction(a) || ts.isFunctionExpression(a))) return null
  let b = a.body
  if (ts.isBlock(b)) {
    const r = b.statements.find(ts.isReturnStatement)
    b = r?.expression
  }
  b = b && unwrap(ts, b)
  if (!b) return null
  if (ts.isIdentifier(b)) return b.text
  if (ts.isPropertyAccessExpression(b)) {
    if (b.name.text === 'default' && ts.isIdentifier(b.expression) && reqs[b.expression.text]) return reqs[b.expression.text]
    return b.name.text
  }
  return null
}

/** const product_1 = __importDefault(require("./product-tag")) -> {product_1: "ProductTag"} */
function requireMap(ts, sf) {
  const out = {}
  const pascal = (s) => s.split(/[-_]/).map((x) => x.charAt(0).toUpperCase() + x.slice(1)).join('')
  ;(function v(n) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const m = /require\(["'](.+?)["']\)/.exec(n.initializer.getText(sf))
      if (m) out[n.name.text] = pascal(m[1].split('/').pop().replace(/\.(js|ts)$/, ''))
    }
    ts.forEachChild(n, v)
  })(sf)
  return out
}

export async function* extract(ctx) {
  const ts = ctx.ts
  const mods = (await modulesPass(ctx)).filter((m) => !m.provider)
  const seen = new Set()
  for (const m of mods) {
    const dir = m.origin === 'core' ? path.join(m.pkgRoot, 'dist/models') : path.join(m.dir, 'models')
    if (!fs.existsSync(dir)) continue
    for (const f of walk(dir, (p) => (m.origin === 'core' ? /\.js$/ : /\.(ts|js)$/).test(p) && !/\.d\.ts$/.test(p) && path.basename(p) !== 'index.js' && path.basename(p) !== 'index.ts')) {
      const sf = parseFile(ctx, f)
      if (!sf || !sf.text.includes('define')) continue
      const defs = []
      const reqs = requireMap(ts, sf)
      ;(function v(n) {
        if (ts.isCallExpression(n) && calleeName(ts, n) === 'define' && ts.isPropertyAccessExpression(unwrap(ts, n.expression)) &&
          /model$/.test(unwrap(ts, n.expression).expression.getText(sf))) defs.push(n)
        ts.forEachChild(n, v)
      })(sf)
      for (const d of defs) {
        const a0 = unwrap(ts, d.arguments[0])
        let name = null, table = null
        if (a0 && ts.isObjectLiteralExpression(a0)) { name = strOf(ts, propOf(ts, a0, 'name')); table = strOf(ts, propOf(ts, a0, 'tableName')) } else name = strOf(ts, a0)
        const fieldsObj = d.arguments[1] && unwrap(ts, d.arguments[1])
        if (!name) continue
        const fields = []
        const relations = []
        if (fieldsObj && ts.isObjectLiteralExpression(fieldsObj)) {
          for (const p of fieldsObj.properties) {
            if (!ts.isPropertyAssignment(p) || !p.name) continue
            const fname = p.name.getText(sf).replace(/['"]/g, '')
            const c = chainOf(ts, p.initializer)
            if (!c) continue
            if (RELATIONS.has(c.type)) relations.push({ name: fname, type: c.type, target: targetOf(ts, c.call, reqs), nullable: c.mods.includes('nullable') })
            else fields.push({ name: fname, type: c.type, nullable: c.mods.includes('nullable') })
          }
        }
        const id = `${m.key}.${name}`
        if (seen.has(`${m.origin}:${id}`)) continue
        seen.add(`${m.origin}:${id}`)
        const rec = await base(ctx, {
          kind: 'model', id, abs: f, line: lineOf(sf, d), origin: m.origin, pkg: m.pkg, pkgRoot: m.pkgRoot,
          text: `${m.origin === 'project' ? 'custom ' : ''}DML model ${name} (table ${table ?? snake(name)}) in ${m.key}: ${fields.length} fields` +
            (relations.length ? `, relations ${relations.map((r) => `${r.type}:${r.name}`).join(' ')}` : ''),
        })
        rec.module = m.key
        rec.model = name
        rec.table = table ?? snake(name)
        rec.fields = fields
        rec.relations = relations
        yield rec
      }
    }
  }
}
