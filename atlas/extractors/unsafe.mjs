import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { posix } from './_util.mjs'
import { flowsPass } from './_flows.mjs'
import { routesPass } from './routes.mjs'
import { extract as extractLinks } from './links.mjs'

export const NAME = 'unsafe'
export const ORDER = 90
export const DEPENDS = ['workflows', 'routes']

const here = path.dirname(fileURLToPath(import.meta.url))

export async function* extract(ctx) {
  const curatedFile = path.join(here, 'unsafe.json')
  const curated = JSON.parse(fs.readFileSync(curatedFile, 'utf8'))
  let i = 0
  for (const c of curated) {
    i++
    yield {
      id: c.id, kind: 'unsafe', origin: 'core', pkg: null, file: 'atlas/extractors/unsafe.json', line: i,
      text: `UNSAFE ${c.id}: ${c.reason} -> ${c.do_instead} [${c.match}]`, reason: c.reason, do_instead: c.do_instead, derived: false,
    }
  }
  // derived 1: project routes shadowing core routes
  const routes = await routesPass(ctx)
  const core = new Set(routes.filter((r) => r.origin === 'core').map((r) => `${r.method} ${r.path}`))
  for (const r of routes.filter((x) => x.origin === 'project')) {
    const id = `${r.method} ${r.path}`
    if (!core.has(id)) continue
    const file = posix(path.relative(ctx.root, r.abs))
    yield {
      id: `shadow:${id}`, kind: 'unsafe', origin: 'project', pkg: null, file, line: r.line, src: `${file}:${r.line}`, derived: true,
      text: `UNSAFE project route ${id} shadows a core route`, reason: `Project route ${id} has the same method and path as a core route and overrides its handler/validators.`,
      do_instead: 'Use a new path, or extend the core route via additional_data + workflow hooks.',
    }
  }
  // derived 2: project step ids that reuse a core step id
  const flows = await flowsPass(ctx)
  const coreSteps = new Set(flows.steps.filter((s) => s.origin === 'core').map((s) => s.id))
  for (const s of flows.steps.filter((x) => x.origin === 'project' && coreSteps.has(x.id))) {
    const file = posix(path.relative(ctx.root, s.abs))
    yield {
      id: `step-id:${s.id}`, kind: 'unsafe', origin: 'project', pkg: null, file, line: s.line, src: `${file}:${s.line}`, derived: true,
      text: `UNSAFE step id ${s.id} reuses a core step id`, reason: 'Step ids are global in the workflow engine; reusing a core id collides at runtime.',
      do_instead: 'Pick a unique, prefixed step id.',
    }
  }
  // derived 3: project links duplicating a core link pair
  const links = []
  for await (const l of extractLinks(ctx)) links.push(l)
  const coreLinks = new Set(links.filter((l) => l.origin === 'core').map((l) => l.id))
  for (const l of links.filter((x) => x.origin === 'project')) {
    const [a, b] = l.id.split('↔')
    const norm = (x) => x.toLowerCase().replace(/[_-]/g, '')
    const dup = [...coreLinks].some((c) => { const [ca, cb] = c.split('↔'); return (norm(ca) === norm(a) && norm(cb) === norm(b)) || (norm(ca) === norm(b) && norm(cb) === norm(a)) })
    if (!dup) continue
    yield {
      id: `link-dup:${l.id}`, kind: 'unsafe', origin: 'project', pkg: null, file: l.file, line: l.line, src: l.src, derived: true,
      text: `UNSAFE project link ${l.id} duplicates a core link`, reason: 'A second link between the same entities creates a competing link table.',
      do_instead: 'Reuse the core link (`medusa-atlas link <module>`) or link to your own entity.',
    }
  }
}
