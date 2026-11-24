// Stub extractor ctx for tests (mirrors the A1 contract: {root, backend, resolvePkg, ts, parsed, shard, warn}).
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

export function loadTsForTests() {
  const here = path.dirname(new URL(import.meta.url).pathname)
  const cands = [
    path.join(here, '../../package.json'),
    process.env.MEDUSA_SMOKE ? path.join(process.env.MEDUSA_SMOKE, 'package.json') : null,
    '/opt/projects/hites/package.json',
  ].filter(Boolean)
  for (const c of cands) {
    try { return createRequire(c)('typescript') } catch { /* next */ }
  }
  throw new Error('typescript not found for tests (npm i -D typescript in the plugin or set MEDUSA_SMOKE)')
}

export function makeCtx(root, backend = root) {
  const ts = loadTsForTests()
  const warnings = []
  const req = createRequire(path.join(backend, 'package.json'))
  return {
    root, backend, ts, warnings,
    resolvePkg(name) {
      try { return path.dirname(req.resolve(`${name}/package.json`)) } catch { return null } // falls back to _util.pkgDir upward search
    },
    warn: (m) => warnings.push(m),
    shard: () => [],
  }
}

export async function collect(mod, ctx) {
  const out = []
  for await (const r of mod.extract(ctx)) out.push(r)
  return out
}

export const exists = (p) => fs.existsSync(p)
