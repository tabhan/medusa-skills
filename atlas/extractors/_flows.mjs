// One shared parse pass over core-flows dist + project src/workflows (workflows/steps/hooks/events extractors).
import path from 'node:path'
import {
  once, walk, pkgDir, pkgJson, parseFile, lineOf, calleeName, unwrap, constMap, strOf, propOf, exportNameOf,
  enumMap, projectSrc, posix,
} from './_util.mjs'

const isSrc = (p) => /\.(ts|tsx|js|mjs)$/.test(p) && !/\.d\.ts$/.test(p) && !/\.(test|spec)\./.test(p)

function receiverName(ts, call) {
  // (0, x.fooWorkflow).runAsStep(...) / fooWorkflow.runAsStep(...)
  let e = unwrap(ts, call.expression)
  if (!ts.isPropertyAccessExpression(e)) return null
  let r = unwrap(ts, e.expression)
  if (ts.isBinaryExpression(r) && r.operatorToken.kind === ts.SyntaxKind.CommaToken) r = unwrap(ts, r.right)
  if (ts.isPropertyAccessExpression(r)) return r.name.text
  if (ts.isIdentifier(r)) return r.text
  return null
}

function scanFile(ctx, file, meta, enums, out) {
  const ts = ctx.ts
  let text = ''
  try { text = (parseFile(ctx, file) && parseFile(ctx, file).text) || '' } catch { return }
  if (!/createWorkflow|createStep|createHook|emitEventStep/.test(text)) return
  const sf = parseFile(ctx, file)
  const consts = constMap(ts, sf)
  const resolve = (a) => {
    if (!a) return null
    a = unwrap(ts, a)
    if (ts.isObjectLiteralExpression(a)) return resolve(propOf(ts, a, 'name'))
    return strOf(ts, a, consts, enums)
  }
  const stack = []
  const localSteps = new Map()
  const fileWfs = []
  ;(function v(n) {
    let pushed = false
    if (ts.isCallExpression(n)) {
      const k = calleeName(ts, n)
      if (k === 'createWorkflow') {
        const wf = {
          id: resolve(n.arguments[0]), exp: exportNameOf(ts, n), abs: file, line: lineOf(sf, n), ...meta,
          calls: new Set(), subs: new Set(), hooks: [], emits: [], localSteps,
        }
        out.workflows.push(wf); fileWfs.push(wf); stack.push(wf); pushed = true
      } else if (k === 'createStep') {
        const st = {
          id: resolve(n.arguments[0]), exp: exportNameOf(ts, n), abs: file, line: lineOf(sf, n), ...meta,
          has_compensation: n.arguments.length >= 3 && !(ts.isIdentifier(n.arguments[2]) && n.arguments[2].text === 'undefined'),
        }
        out.steps.push(st)
        if (st.exp) localSteps.set(st.exp, st)
      } else if (k === 'createHook') {
        const wf = stack[stack.length - 1] ?? null
        const h = { hook: resolve(n.arguments[0]), wf, abs: file, line: lineOf(sf, n), ...meta }
        out.hooks.push(h)
        if (wf && h.hook) wf.hooks.push(h.hook)
      } else if (k === 'emitEventStep') {
        const wf = stack[stack.length - 1] ?? null
        const o = unwrap(ts, n.arguments[0])
        const ev = o && ts.isObjectLiteralExpression(o) ? resolve(propOf(ts, o, 'eventName')) : null
        const raw = o && ts.isObjectLiteralExpression(o) && propOf(ts, o, 'eventName') ? propOf(ts, o, 'eventName').getText(sf) : null
        out.emits.push({ event: ev, raw, wf, abs: file, line: lineOf(sf, n), ...meta })
        if (wf && ev && !wf.emits.includes(ev)) wf.emits.push(ev)
      }
      if (stack.length && k && k !== 'createWorkflow') {
        const top = stack[stack.length - 1]
        if (k === 'runAsStep') { const r = receiverName(ts, n); if (r) top.subs.add(r) } else top.calls.add(k)
      }
    }
    ts.forEachChild(n, v)
    if (pushed) stack.pop()
  })(sf)
}

function scanHookHandlers(ctx, files, out) {
  const ts = ctx.ts
  for (const file of files) {
    const sf = parseFile(ctx, file)
    if (!sf || !sf.text.includes('.hooks.')) continue
    ;(function v(n) {
      if (ts.isCallExpression(n)) {
        const e = unwrap(ts, n.expression)
        if (ts.isPropertyAccessExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'hooks') {
          let r = unwrap(ts, e.expression.expression)
          if (ts.isBinaryExpression(r) && r.operatorToken.kind === ts.SyntaxKind.CommaToken) r = unwrap(ts, r.right)
          const wfExp = ts.isPropertyAccessExpression(r) ? r.name.text : ts.isIdentifier(r) ? r.text : null
          if (wfExp) out.handlers.push({ wfExp, hook: e.name.text, abs: file, line: lineOf(sf, n) })
        }
      }
      ts.forEachChild(n, v)
    })(sf)
  }
}

export function flowsPass(ctx) {
  return once(ctx, 'flows', async () => {
    const out = { workflows: [], steps: [], hooks: [], emits: [], handlers: [] }
    const enums = await enumMap(ctx)
    const cf = pkgDir(ctx, '@medusajs/core-flows')
    if (cf) {
      const meta = { origin: 'core', pkg: '@medusajs/core-flows', pkgRoot: cf, version: pkgJson(cf).version }
      for (const f of walk(path.join(cf, 'dist'), (p) => p.endsWith('.js') && !p.endsWith('.d.js'))) scanFile(ctx, f, meta, enums, out)
    }
    const srcDir = projectSrc(ctx)
    const meta = { origin: 'project', pkg: null, pkgRoot: null }
    for (const f of walk(path.join(srcDir, 'workflows'), isSrc)) scanFile(ctx, f, meta, enums, out)
    scanHookHandlers(ctx, walk(srcDir, isSrc), out)

    // resolve step usage
    const stepsByExp = new Map()
    for (const s of out.steps) if (s.exp && !stepsByExp.has(s.exp)) stepsByExp.set(s.exp, s)
    const wfByExp = new Map()
    for (const w of out.workflows) if (w.exp && !wfByExp.has(w.exp)) wfByExp.set(w.exp, w)
    for (const w of out.workflows) {
      const ids = []
      for (const c of w.calls) {
        const s = w.localSteps.get(c) ?? stepsByExp.get(c)
        if (s?.id && !ids.includes(s.id)) { ids.push(s.id); (s.used_by ??= []).includes(w.id) || s.used_by.push(w.id) }
      }
      w.stepIds = ids
      w.subWorkflows = [...w.subs].map((x) => wfByExp.get(x)?.id).filter(Boolean)
    }
    out.wfByExp = wfByExp
    out.posix = posix
    return out
  })
}
