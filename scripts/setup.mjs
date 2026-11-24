#!/usr/bin/env node
// aaxis-medusa setup: idempotent installer invoked by commands/setup.md.
//
//   node scripts/setup.mjs [--project DIR] [--dry-run] [--force] [--no-atlas] [--no-deps]
//   node scripts/setup.mjs --status [--json] [--project DIR]   one line per area (gitignore, atlas, notes, memory); exit 2 when something is left
//
// Installs into the consuming Medusa project: .gitignore entry, .claude/skill-extensions/*.md,
// .claude/playbooks/**, ADR templates (as Proposed, under <paths.adrs>/proposed/), the managed
// [ai-sdlc] CLAUDE.md block, then checks dependencies and builds the atlas index.
// Never overwrites a file the user edited (hash recorded in .medusa-ai/setup.json) unless --force.
// Never runs git. Exit codes: 0 done (changes or not), 1 usage / no Medusa project.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { unmigrated, memoryDirs } from '../atlas/memory.mjs'
import { noteFiles } from '../atlas/notes.mjs'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TEMPLATES = path.join(PLUGIN_ROOT, 'templates')
const BLOCK_START = '<!-- aaxis-medusa:start -->'
const BLOCK_END = '<!-- aaxis-medusa:end -->'
const DEFAULT_ADRS = 'docs/adrs'
const ADR_ORDER = ['medusa-extension-strategy', 'workflows-for-business-logic', 'medusa-test-harness']
const DOCS_MCP_URL = 'https://docs.medusajs.com/mcp'

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const posix = (p) => p.split(path.sep).join('/')
const read = (p) => fs.readFileSync(p, 'utf8')
const exists = (p) => fs.existsSync(p)

function parseArgs(argv) {
  const o = { project: process.cwd(), dryRun: false, force: false, atlas: true, deps: true, status: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') o.dryRun = true
    else if (a === '--force') o.force = true
    else if (a === '--no-atlas') o.atlas = false
    else if (a === '--no-deps') o.deps = false
    else if (a === '--status') o.status = true
    else if (a === '--json') o.json = true
    else if (a === '--project') o.project = path.resolve(argv[++i] ?? '')
    else if (a.startsWith('--project=')) o.project = path.resolve(a.slice('--project='.length))
    else throw new Error(`unknown argument: ${a}`)
  }
  return o
}

// --- project detection (same rules as the atlas: design.md section 4) -------------------------

const hasMedusaConfig = (dir) => ['medusa-config.ts', 'medusa-config.js', 'medusa-config.mjs', 'medusa-config.cjs'].some((f) => exists(path.join(dir, f)))

function findBackend(start) {
  // nearest ancestor containing medusa-config.*
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (hasMedusaConfig(dir)) return dir
    if (path.dirname(dir) === dir) break
  }
  // workspace root: apps/* and packages/*
  for (const group of ['apps', 'packages']) {
    const g = path.join(start, group)
    if (!exists(g)) continue
    for (const name of fs.readdirSync(g).sort()) {
      const d = path.join(g, name)
      if (fs.statSync(d).isDirectory() && hasMedusaConfig(d)) return d
    }
  }
  return null
}

function findWorkspaceRoot(backend, start) {
  // the directory holding .git, else the nearest ancestor of the backend with a workspaces package.json, else start
  for (let dir = backend; ; dir = path.dirname(dir)) {
    if (exists(path.join(dir, '.git'))) return dir
    if (path.dirname(dir) === dir) break
  }
  for (let dir = backend; ; dir = path.dirname(dir)) {
    const pj = path.join(dir, 'package.json')
    if (exists(pj)) {
      try { if (JSON.parse(read(pj)).workspaces) return dir } catch { /* ignore */ }
    }
    if (path.dirname(dir) === dir) break
  }
  return hasMedusaConfig(start) ? start : path.resolve(start)
}

function resolveProject(projectArg) {
  const start = path.resolve(projectArg)
  let backend = null
  // optional override: <root>/.medusa-ai/config.json {"backend":"apps/backend"}
  for (let dir = start; ; dir = path.dirname(dir)) {
    const cfg = path.join(dir, '.medusa-ai', 'config.json')
    if (exists(cfg)) {
      try {
        const b = JSON.parse(read(cfg)).backend
        if (b && hasMedusaConfig(path.join(dir, b))) { backend = path.join(dir, b); break }
      } catch { /* ignore */ }
    }
    if (path.dirname(dir) === dir) break
  }
  backend ??= findBackend(start)
  if (!backend) return null
  return { backend, root: findWorkspaceRoot(backend, start) }
}

// --- actions ------------------------------------------------------------------------------------

class Report {
  constructor() { this.lines = []; this.changed = 0 }
  add(sym, msg, changed = false) { this.lines.push(`${sym} ${msg}`); if (changed) this.changed++ }
}

function writeFile(opts, file, content) {
  if (opts.dryRun) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function loadState(root) {
  const f = path.join(root, '.medusa-ai', 'setup.json')
  try {
    const s = JSON.parse(read(f))
    if (s && typeof s === 'object' && s.files && typeof s.files === 'object') return s
  } catch { /* fresh */ }
  return { version: 1, files: {} }
}

function saveState(opts, root, state) {
  writeFile(opts, path.join(root, '.medusa-ai', 'setup.json'), JSON.stringify(state, null, 2) + '\n')
}

function listFiles(dir) {
  if (!exists(dir)) return []
  const out = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) out.push(path.relative(dir, p))
    }
  }
  walk(dir)
  return out
}

/** Install one managed file. Returns nothing; records into report + state. */
function installManaged({ opts, root, state, report, rel, content }) {
  const dest = path.join(root, rel)
  const key = posix(rel)
  const want = sha(content)
  if (!exists(dest)) {
    writeFile(opts, dest, content)
    state.files[key] = want
    report.add('+', `create  ${key}`, true)
    return
  }
  const have = read(dest)
  const haveHash = sha(have)
  if (haveHash === want) {
    state.files[key] = want
    report.add('=', `ok      ${key}`)
    return
  }
  const pristine = state.files[key] === haveHash // unchanged since we wrote it
  if (pristine) {
    writeFile(opts, dest, content)
    state.files[key] = want
    report.add('~', `update  ${key} (template changed, your copy was unmodified)`, true)
  } else if (opts.force) {
    if (!opts.dryRun) fs.writeFileSync(`${dest}.bak`, have)
    writeFile(opts, dest, content)
    state.files[key] = want
    report.add('~', `force   ${key} (previous content saved as ${key}.bak)`, true)
  } else {
    report.add('!', `kept    ${key} (differs from the template and was not written by setup; --force overwrites)`)
  }
}

function installGitignore({ opts, root, report }) {
  const file = path.join(root, '.gitignore')
  const snippet = read(path.join(TEMPLATES, 'gitignore.snippet'))
  const cur = exists(file) ? read(file) : ''
  const has = cur.split(/\r?\n/).some((l) => ['.medusa-ai', '.medusa-ai/', '/.medusa-ai', '/.medusa-ai/'].includes(l.trim()))
  if (has) { report.add('=', 'ok      .gitignore (.medusa-ai/ already ignored)'); return }
  const sep = cur === '' || cur.endsWith('\n') ? '' : '\n'
  writeFile(opts, file, cur + sep + snippet)
  report.add(cur === '' && !exists(file) ? '+' : '~', 'update  .gitignore (+ .medusa-ai/)', true)
}

function installNotesDir({ opts, root, report }) {
  const file = path.join(root, '.medusa-ai', 'notes', '.gitignore')
  if (exists(file)) { report.add('=', 'ok      .medusa-ai/notes/.gitignore'); return }
  writeFile(opts, file, '*\n')
  report.add('+', 'create  .medusa-ai/notes/.gitignore (project notes stay untracked)', true)
}

function readAdrDir(root) {
  // CLAUDE.md [ai-sdlc] paths.adrs wins over the default (outside or inside our block).
  const f = path.join(root, 'CLAUDE.md')
  if (exists(f)) {
    const m = read(f).match(/^\s*paths\.adrs\s*=\s*["']([^"']+)["']/m)
    if (m) return m[1].replace(/\/+$/, '')
  }
  return DEFAULT_ADRS
}

function installAdrs({ opts, root, state, report, adrsRel }) {
  const adrsDir = path.join(root, adrsRel)
  const proposedDir = path.join(adrsDir, 'proposed')
  const dir = path.join(TEMPLATES, 'adr')
  const rank = (f) => { const i = ADR_ORDER.indexOf(f.replace(/\.md$/, '')); return i === -1 ? ADR_ORDER.length : i }
  const files = listFiles(dir).filter((f) => f.endsWith('.md')).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  const created = [] // names planned or written in this run, so a dry run numbers like a real run
  const entries = () => [...(exists(adrsDir) ? fs.readdirSync(adrsDir) : []), ...(exists(proposedDir) ? fs.readdirSync(proposedDir) : []), ...created]
  for (const f of files) {
    const slug = f.replace(/\.md$/, '')
    const key = `adr:${slug}`
    const present = entries().find((n) => new RegExp(`^\\d+-${slug}\\.md$`).test(n))
    if (present) {
      state.files[key] ??= 'present'
      report.add('=', `ok      ${posix(adrsRel)}/…${present} (ADR already present)`)
      continue
    }
    if (state.files[key] && state.files[key] !== 'present' && !opts.force) {
      report.add('!', `kept    ${posix(adrsRel)}: ADR "${slug}" was installed before and has since been removed; --force reinstalls`)
      continue
    }
    const nums = entries().map((n) => /^(\d+)-/.exec(n)).filter(Boolean).map((m) => Number(m[1]))
    const n = String(Math.max(0, ...nums) + 1).padStart(4, '0')
    const content = read(path.join(dir, f)).replaceAll('{{NNNN}}', n)
    const rel = posix(path.join(adrsRel, 'proposed', `${n}-${slug}.md`))
    writeFile(opts, path.join(root, rel), content)
    created.push(`${n}-${slug}.md`)
    state.files[key] = sha(content)
    report.add('+', `create  ${rel} (Proposed: review, then git mv to ${posix(adrsRel)}/ to accept)`, true)
  }
}

function installBlock({ opts, root, report }) {
  const file = path.join(root, 'CLAUDE.md')
  const block = read(path.join(TEMPLATES, 'claude-md-block.md')).trimEnd() + '\n'
  if (!exists(file)) {
    writeFile(opts, file, `# CLAUDE.md\n\n${block}`)
    report.add('+', 'create  CLAUDE.md ([ai-sdlc] block)', true)
    return
  }
  const cur = read(file)
  const s = cur.indexOf(BLOCK_START)
  const e = cur.indexOf(BLOCK_END)
  if (s !== -1 && e > s) {
    const next = cur.slice(0, s) + block.trimEnd() + cur.slice(e + BLOCK_END.length)
    if (next === cur) { report.add('=', 'ok      CLAUDE.md (block current)'); return }
    writeFile(opts, file, next)
    report.add('~', 'update  CLAUDE.md (block refreshed)', true)
    return
  }
  if (/^\s*\[ai-sdlc\]\s*$/m.test(cur)) {
    report.add('!', 'kept    CLAUDE.md has its own [ai-sdlc] block outside our markers; merge manually: keep your keys, and make sure `paths.adrs` matches where ADRs live')
    return
  }
  const sep = cur.endsWith('\n\n') ? '' : cur.endsWith('\n') ? '\n' : '\n\n'
  writeFile(opts, file, cur + sep + block)
  report.add('~', 'update  CLAUDE.md (+ [ai-sdlc] block)', true)
}

// --- dependency checks (best effort, read-only) ---------------------------------------------------

function jsonOrNull(p) { try { return JSON.parse(read(p)) } catch { return null } }

function checkDeps({ root, backend }) {
  const lines = []
  const home = process.env.HOME || os.homedir()
  const plugins = new Set()
  for (const f of [path.join(home, '.claude', 'settings.json'), path.join(root, '.claude', 'settings.json'), path.join(root, '.claude', 'settings.local.json')]) {
    const s = jsonOrNull(f)
    for (const [k, v] of Object.entries(s?.enabledPlugins ?? {})) if (v) plugins.add(k.split('@')[0])
  }
  const mcpUrls = []
  const collect = (servers) => { for (const [name, def] of Object.entries(servers ?? {})) mcpUrls.push({ name, url: def?.url ?? '' }) }
  collect(jsonOrNull(path.join(root, '.mcp.json'))?.mcpServers)
  const cj = jsonOrNull(path.join(home, '.claude.json'))
  collect(cj?.mcpServers)
  for (const dir of new Set([root, backend])) collect(cj?.projects?.[dir]?.mcpServers)

  const rows = [
    ['medusa-dev', plugins.has('medusa-dev'), '/plugin marketplace add medusajs/medusa-agent-skills  then  /plugin install medusa-dev@medusa'],
    ['ecommerce-storefront', plugins.has('ecommerce-storefront') || !exists(path.join(root, 'apps', 'storefront')), '/plugin install ecommerce-storefront@medusa (only needed when there is a storefront)'],
    ['ai-sdlc-c1', plugins.has('ai-sdlc-c1'), 'install the ai-sdlc-c1 plugin (the skill extensions and playbooks setup installs are read by it)'],
    ['medusa-docs MCP', mcpUrls.some((m) => m.url.includes('docs.medusajs.com/mcp')), `claude mcp add --transport http medusa-docs ${DOCS_MCP_URL}`],
  ]
  for (const [name, ok, fix] of rows) lines.push(ok ? `= dep ok  ${name}` : `! dep missing  ${name} -> ${fix}`)
  lines.push('  (dependency detection is best effort: user-level and project settings, .mcp.json, ~/.claude.json)')
  return lines
}

// --- atlas ---------------------------------------------------------------------------------------

function buildAtlas({ opts, root }) {
  const bin = path.join(PLUGIN_ROOT, 'bin', 'medusa-atlas')
  if (!exists(bin)) return '! atlas   bin/medusa-atlas not found in the plugin; build skipped'
  if (opts.dryRun) return `~ atlas   would run: node ${bin} build --project ${root}`
  const r = spawnSync(process.execPath, [bin, 'build', '--project', root], { encoding: 'utf8', timeout: 180000, cwd: root })
  const tail = ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-3).join(' | ')
  if (r.status === 0) return `= atlas   built (${tail || 'ok'})`
  const hint = r.status === 3 ? ' (needs typescript: npm i -D typescript)' : ''
  return `! atlas   build exited ${r.status}${hint}: ${tail}. Retry later: medusa-atlas build`
}

// --- status --------------------------------------------------------------------------------------

/** [[area, value, ok]]: what is left to do for this project (read-only). */
export function statusRows({ root, backend }) {
  const rows = []
  const gi = exists(path.join(root, '.gitignore')) && read(path.join(root, '.gitignore')).split(/\r?\n/).some((l) => ['.medusa-ai', '.medusa-ai/', '/.medusa-ai', '/.medusa-ai/'].includes(l.trim()))
  rows.push(['gitignore', gi ? 'ok' : 'missing .medusa-ai/; run /aaxis-medusa:setup', gi])
  const atlas = exists(path.join(root, '.medusa-ai', 'atlas', 'manifest.json'))
  rows.push(['atlas', atlas ? 'ok' : 'not built; run: medusa-atlas build', atlas])
  const n = noteFiles(root).length
  const shard = exists(path.join(root, '.medusa-ai', 'atlas', 'notes.jsonl'))
  rows.push(['notes', n === 0 ? 'ok (none)' : shard ? `ok (${n})` : `${n} not indexed; run: medusa-atlas build --shard notes`, n === 0 || shard])
  const pending = memoryDirs([root, backend]).reduce((a, d) => a + unmigrated(d).length, 0)
  rows.push(['memory', pending ? `${pending} unmigrated; run /aaxis-medusa:notes-migrate` : 'ok', !pending])
  return rows
}

// --- main ----------------------------------------------------------------------------------------

export function run(argv) {
  const opts = parseArgs(argv)
  const found = resolveProject(opts.project)
  if (!found) {
    return { code: 1, out: `no Medusa project found from ${opts.project} (looked for medusa-config.* up the tree and in apps/*, packages/*)\n` }
  }
  const { root, backend } = found
  if (opts.status) {
    const rows = statusRows({ root, backend })
    const text = opts.json ? JSON.stringify(Object.fromEntries(rows.map(([k, v, ok]) => [k, { value: v, ok }]))) + '\n' : rows.map(([k, v]) => `${k.padEnd(10)} ${v}`).join('\n') + '\n'
    return { code: rows.every((r) => r[2]) ? 0 : 2, out: text }
  }
  const report = new Report()
  const state = loadState(root)
  const head = [`aaxis-medusa setup${opts.dryRun ? ' (dry run, nothing written)' : ''}`, `  project root: ${root}`, `  backend:      ${path.relative(root, backend) || '.'}`]

  installGitignore({ opts, root, report })
  installNotesDir({ opts, root, report })

  for (const f of listFiles(path.join(TEMPLATES, 'skill-extensions'))) {
    installManaged({ opts, root, state, report, rel: path.join('.claude', 'skill-extensions', f), content: read(path.join(TEMPLATES, 'skill-extensions', f)) })
  }
  for (const f of listFiles(path.join(TEMPLATES, 'playbooks'))) {
    installManaged({ opts, root, state, report, rel: path.join('.claude', 'playbooks', f), content: read(path.join(TEMPLATES, 'playbooks', f)) })
  }

  // a paths.adrs the user already set in CLAUDE.md decides where ADRs go
  const adrsRel = readAdrDir(root)
  installAdrs({ opts, root, state, report, adrsRel })
  installBlock({ opts, root, report })

  saveState(opts, root, state)

  const out = [...head, '', ...report.lines]
  out.push('', `${report.changed} change(s)${opts.dryRun ? ' planned' : ' made'}.`)
  const mem = statusRows({ root, backend }).find((r) => r[0] === 'memory')
  out.push('', `${mem[2] ? '=' : '!'} memory  ${mem[1]}`)
  if (opts.deps) out.push('', ...checkDeps({ root, backend }))
  if (opts.atlas) out.push('', buildAtlas({ opts, root }))
  out.push('', 'Review the Proposed ADRs, accept with git mv, and commit the installed files yourself; setup never runs git.')
  return { code: 0, out: out.join('\n') + '\n' }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { code, out } = run(process.argv.slice(2))
    process.stdout.write(out)
    process.exit(code)
  } catch (e) {
    process.stderr.write(`setup: ${e.message}\n`)
    process.exit(1)
  }
}
