// Opt-in smoke test: MEDUSA_SMOKE=/opt/projects/hites node --test tests/smoke.hites.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { makeCtx, collect } from './fixtures/ctx.mjs'

const ROOT = process.env.MEDUSA_SMOKE
const skip = !ROOT || !fs.existsSync(ROOT) ? 'set MEDUSA_SMOKE=<medusa project root>' : false
const backend = () => {
  if (fs.existsSync(path.join(ROOT, 'medusa-config.ts'))) return ROOT
  const c = path.join(ROOT, 'apps/backend')
  return fs.existsSync(c) ? c : ROOT
}
const MIN = { workflows: 300, steps: 400, hooks: 80, events: 80, routes: 300, zones: 80, modules: 20, models: 100, links: 15, middlewares: 100, services: 300 }

test('hites smoke: counts within ranges, build < 10s, sample hits', { skip }, async () => {
  const ctx = makeCtx(ROOT, backend())
  const t0 = Date.now()
  const out = {}
  for (const n of ['workflows', 'steps', 'hooks', 'events', 'modules', 'models', 'links', 'routes', 'middlewares', 'subscribers', 'jobs', 'zones', 'services', 'unsafe']) {
    out[n] = await collect(await import(`../atlas/extractors/${n}.mjs`), ctx)
  }
  const ms = Date.now() - t0
  for (const [n, min] of Object.entries(MIN)) assert.ok(out[n].length >= min, `${n}: ${out[n].length} < ${min}`)
  assert.ok(ms < 10000, `extractors took ${ms}ms`)
  const find = (n, id) => out[n].find((r) => r.id === id)
  const h = find('hooks', 'create-products.productsCreated')
  assert.equal(h.workflow_export, 'createProductsWorkflow')
  assert.deepEqual(find('events', 'product.created').emitted_by.includes('create-products'), true)
  assert.ok(find('routes', 'POST /admin/products'))
  assert.ok(find('zones', 'product.details.after'))
  assert.ok(find('modules', 'product'))
  assert.ok(find('models', 'product.ProductTag'))
  assert.ok(out.links.some((l) => /cart/.test(l.id) && /promotion/.test(l.id)))
  assert.ok(out.middlewares.some((m) => m.origin === 'project' && m.matcher === '/store/search'))
  assert.ok(out.routes.some((r) => r.origin === 'project' && r.path === '/store/custom'))
  // no unresolved ids
  for (const n of ['workflows', 'steps', 'hooks']) assert.equal(out[n].filter((r) => /^\?/.test(r.id)).length, 0, n)
})
