import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeCtx, collect } from '../fixtures/ctx.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(here, '../fixtures/medusa-mini')
const ctx = makeCtx(ROOT, path.join(ROOT, 'apps/backend'))
const cache = {}
async function run(name) {
  if (!cache[name]) cache[name] = collect(await import(`../../atlas/extractors/${name}.mjs`), ctx)
  return cache[name]
}
const byId = (rs, id, origin) => rs.find((r) => r.id === id && (!origin || r.origin === origin))

test('every extractor honours the contract (NAME/ORDER/DEPENDS/extract) and common fields', async () => {
  for (const n of ['workflows', 'steps', 'hooks', 'events', 'modules', 'services', 'models', 'links', 'routes', 'middlewares', 'subscribers', 'jobs', 'zones', 'unsafe']) {
    const m = await import(`../../atlas/extractors/${n}.mjs`)
    assert.equal(m.NAME, n)
    assert.equal(typeof m.ORDER, 'number')
    assert.ok(Array.isArray(m.DEPENDS))
    for (const r of await run(n)) {
      for (const f of ['id', 'kind', 'text', 'file', 'line', 'origin', 'pkg']) assert.ok(r[f] !== undefined && r[f] !== null || f === 'pkg', `${n}: missing ${f} in ${JSON.stringify(r).slice(0, 120)}`)
      assert.ok(r.origin === 'core' || r.origin === 'project')
    }
  }
})

test('workflows: unwraps (0, x.createWorkflow), resolves ids via consts, steps, hooks, events', async () => {
  const wfs = await run('workflows')
  const w = byId(wfs, 'createProductsWorkflow')
  assert.equal(w.wf_id, 'create-products')
  assert.deepEqual(w.steps, ['validate-product-input', 'create-products', 'emit-event-step'])
  assert.deepEqual(w.hooks, ['productsCreated'])
  assert.deepEqual(w.emits, ['product.created'])
  assert.equal(w.file, 'node_modules/@medusajs/core-flows/dist/product/workflows/create-products.js')
  assert.equal(w.line, 10)
  assert.ok(w.loc.startsWith('dist/product/workflows/create-products.js:'))
  const p = byId(wfs, 'createBlogPostWorkflow')
  assert.equal(p.origin, 'project')
  assert.equal(p.file, 'apps/backend/src/workflows/create-blog.ts')
  assert.deepEqual(p.emits, ['blog.created'])
  assert.equal(p.src, 'apps/backend/src/workflows/create-blog.ts:12')
})

test('steps: ids resolved through exports map, compensation, used_by', async () => {
  const st = await run('steps')
  const s = byId(st, 'create-products')
  assert.equal(s.export, 'createProductsStep')
  assert.equal(s.has_compensation, true)
  assert.deepEqual(s.used_by.sort(), ['create-products', 'update-products'])
  assert.equal(byId(st, 'validate-product-input').has_compensation, false)
  assert.equal(byId(st, 'create-blog-post', 'project').has_compensation, true)
})

test('hooks: attributed to the enclosing createWorkflow, with project handlers', async () => {
  const hs = await run('hooks')
  const h = byId(hs, 'create-products.productsCreated')
  assert.equal(h.workflow_export, 'createProductsWorkflow')
  assert.equal(h.usage, 'createProductsWorkflow.hooks.productsCreated(...)')
  assert.deepEqual(h.project_handlers, ['apps/backend/src/workflows/hooks/product-created.ts:3'])
  assert.ok(byId(hs, 'update-products.productsUpdated'))
  assert.ok(byId(hs, 'create-blog-post.blogPostCreated', 'project'))
})

test('events: enum resolution, TS-enum IIFE, emitters and subscribers', async () => {
  const ev = await run('events')
  const e = byId(ev, 'product.created')
  assert.equal(e.const, 'ProductWorkflowEvents.CREATED')
  assert.deepEqual(e.emitted_by, ['create-products'])
  assert.deepEqual(e.subscribers, ['apps/backend/src/subscribers/product-created.ts'])
  assert.equal(byId(ev, 'payment.webhook_received').const, 'PaymentWebhookEvents.WebhookReceived')
  assert.equal(byId(ev, 'blog.created').origin, 'project')
  assert.deepEqual(byId(ev, 'blog.created').emitted_by, ['create-blog-post'])
})

test('modules: core Module(Modules.X) + custom module + config registration', async () => {
  const ms = await run('modules')
  const p = byId(ms, 'product')
  assert.equal(p.pkg, '@medusajs/product')
  assert.equal(p.service, 'ProductModuleService')
  assert.equal(p.custom, false)
  const b = byId(ms, 'blog')
  assert.equal(b.custom, true)
  assert.equal(b.registered_in_config, true)
  assert.equal(b.resolve, './src/modules/blog')
})

test('models: DML fields, nullable, relations, default-import target, table', async () => {
  const ms = await run('models')
  const t = byId(ms, 'product.ProductTag')
  assert.equal(t.table, 'product_tag')
  assert.deepEqual(t.fields.map((f) => `${f.name}:${f.type}:${f.nullable}`), ['id:id:false', 'value:text:false', 'external_id:text:true'])
  assert.deepEqual(t.relations, [{ name: 'products', type: 'manyToMany', target: 'Product', nullable: false }])
  const post = byId(ms, 'blog.post')
  assert.equal(post.origin, 'project')
  assert.equal(post.relations[0].type, 'hasMany')
})

test('services: generated CRUD vs hand-written, pluralisation, skips private/underscore', async () => {
  const ss = await run('services')
  assert.equal(byId(ss, 'ProductModuleService.listProductCategories').generated, true)
  assert.equal(byId(ss, 'ProductModuleService.createProductCategories').generated, true)
  assert.equal(byId(ss, 'ProductModuleService.retrieveProduct').generated, false)
  assert.equal(byId(ss, 'ProductModuleService.helperThing').generated, false)
  assert.equal(byId(ss, 'ProductModuleService.createProductVariants_'), undefined)
  assert.equal(byId(ss, 'BlogModuleService.listPosts').origin, 'project')
  assert.equal(byId(ss, 'BlogModuleService.publish').generated, false)
  assert.equal(byId(ss, 'BlogModuleService.secret'), undefined)
})

test('links: core definition and project defineLink', async () => {
  const ls = await run('links')
  const c = byId(ls, 'cart.Cart↔promotion.Promotion')
  assert.equal(c.link_name, 'cart_promotion')
  assert.equal(c.isList, true)
  assert.equal(c.deleteCascade, true)
  const p = byId(ls, 'product.product↔blog.post')
  assert.equal(p.origin, 'project')
  assert.equal(p.isList, true)
  assert.equal(p.deleteCascade, true)
  assert.equal(p.readOnly, false)
})

test('routes: [id] -> :id, exported methods only, scope, project TS forms', async () => {
  const rs = await run('routes')
  assert.ok(byId(rs, 'POST /admin/products', 'core'))
  assert.ok(byId(rs, 'DELETE /admin/products/:id', 'core'))
  assert.equal(byId(rs, 'DELETE /admin/products/:id', 'core').scope, 'admin')
  assert.ok(byId(rs, 'GET /store/custom', 'project'))
  assert.ok(byId(rs, 'POST /store/custom', 'project'))
  assert.ok(byId(rs, 'DELETE /store/custom/:id', 'project'))
  assert.equal(rs.filter((r) => r.id === 'PUT /admin/products').length, 0)
})

test('middlewares: matcher, method list, middleware names, additionalDataValidator', async () => {
  const ms = await run('middlewares')
  const c = byId(ms, '/admin/products POST', 'core')
  assert.deepEqual(c.middlewares, ['validateAndTransformBody()', 'validateAndTransformQuery()'])
  assert.equal(c.additionalDataValidator, true)
  assert.deepEqual(byId(ms, '/admin/products/:id GET').middlewares, ['...authorizeNested', 'authenticate'])
  const p = byId(ms, '/store/custom POST,PUT', 'project')
  assert.equal(p.additionalDataValidator, true)
  assert.deepEqual(p.method, ['POST', 'PUT'])
  assert.ok(byId(ms, '/admin/custom', 'project'))
})

test('subscribers: string, array, enum member, subscriberId', async () => {
  const ss = await run('subscribers')
  const proj = ss.find((s) => s.origin === 'project')
  assert.deepEqual(proj.events, ['product.created', 'blog.created'])
  assert.equal(proj.subscriberId, 'product-created-handler')
  const core = ss.find((s) => s.origin === 'core')
  assert.deepEqual(core.events, ['payment.webhook_received'])
})

test('jobs: config name/schedule/numberOfExecutions', async () => {
  const j = byId(await run('jobs'), 'sync-posts')
  assert.equal(j.schedule, '0 * * * *')
  assert.equal(j.numberOfExecutions, 3)
})

test('zones: injection zones incl. legacy flag, aggregate/custom-field arrays skipped, widgets mapped, unknown zone flagged', async () => {
  const zs = await run('zones')
  assert.equal(byId(zs, 'product.details.after').legacy, true)
  assert.deepEqual(byId(zs, 'product.details.after').widgets, ['apps/backend/src/admin/widgets/product-widget.tsx:4'])
  assert.equal(byId(zs, 'product.details').legacy, undefined)
  assert.equal(zs.filter((z) => z.id === 'create').length, 0)
  assert.equal(zs.filter((z) => z.id === 'product.list').length, 1)
  const u = byId(zs, 'product.nowhere.after')
  assert.equal(u.unknown_zone, true)
})

test('unsafe: curated entries + derived route shadowing', async () => {
  const us = await run('unsafe')
  assert.ok(us.filter((u) => !u.derived).length >= 15)
  for (const u of us) { assert.ok(u.reason && u.do_instead) }
  assert.ok(byId(us, 'shadow:POST /admin/products'))
})

test('extractors are deterministic (two fresh ctx runs give identical records)', async () => {
  const ctx2 = makeCtx(ROOT, path.join(ROOT, 'apps/backend'))
  const m = await import('../../atlas/extractors/workflows.mjs')
  const a = await collect(m, ctx2)
  assert.deepEqual(a, await run('workflows'))
})

test('src/gh resolution via srcmap when A3 is present', async (t) => {
  let sm
  try { sm = await import('../../atlas/srcmap.mjs') } catch { return t.skip('srcmap.mjs not present') }
  if (typeof sm.resolveSrc !== 'function') return t.skip('resolveSrc missing')
  const w = byId(await run('workflows'), 'createProductsWorkflow')
  assert.equal(w.src, 'src/product/workflows/create-products.ts:12')
  assert.equal(w.src_on_disk, false)
  assert.match(w.gh, /^https:\/\/github\.com\/medusajs\/medusa\/blob\/v2\.23\.0\/packages\/core\/core-flows\/src\/product\/workflows\/create-products\.ts#L12$/)
})
