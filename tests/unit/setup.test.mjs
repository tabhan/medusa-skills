import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SETUP = path.join(ROOT, 'scripts', 'setup.mjs')
const EXT = ['role-architect', 'role-dev', 'role-tester', 'design-db', 'design-backend-api']

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aaxis-medusa-setup-'))
}

/** A workspace like the DTC starter: root package.json, apps/backend/medusa-config.ts. */
function project() {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', workspaces: ['apps/*'] }))
  fs.mkdirSync(path.join(dir, 'apps', 'backend'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'apps', 'backend', 'medusa-config.ts'), 'export default {}\n')
  fs.mkdirSync(path.join(dir, '.git'))
  return dir
}

function setup(dir, ...args) {
  const home = tmp()
  const r = spawnSync(process.execPath, [SETUP, '--project', dir, '--no-atlas', ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  return { status: r.status, out: r.stdout, err: r.stderr, home }
}

function snapshot(dir) {
  const out = {}
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.name === '.git' || e.name === 'node_modules') continue
      if (e.isDirectory()) walk(p)
      else out[path.relative(dir, p)] = crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')
    }
  }
  walk(dir)
  return out
}

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8')

test('first run installs gitignore, extensions, ADRs and the CLAUDE.md block', () => {
  const dir = project()
  const r = setup(dir)
  assert.equal(r.status, 0, r.err)
  assert.match(read(dir, '.gitignore'), /^\.medusa-ai\/$/m)
  for (const n of EXT) assert.ok(fs.existsSync(path.join(dir, '.claude/skill-extensions', `${n}.md`)), n)
  const adrs = fs.readdirSync(path.join(dir, 'docs/adrs/proposed')).sort()
  assert.deepEqual(adrs.map((f) => f.replace(/^\d+-/, '')), ['medusa-extension-strategy.md', 'workflows-for-business-logic.md', 'medusa-test-harness.md'])
  assert.match(adrs[0], /^0001-/)
  assert.match(read(dir, 'docs/adrs/proposed/' + adrs[0]), /^# ADR-0001:/m)
  assert.match(read(dir, 'docs/adrs/proposed/' + adrs[0]), /\*\*Status:\*\* Proposed/)
  const md = read(dir, 'CLAUDE.md')
  assert.match(md, /<!-- aaxis-medusa:start -->[\s\S]*\[ai-sdlc\][\s\S]*<!-- aaxis-medusa:end -->/)
  assert.ok(fs.existsSync(path.join(dir, '.medusa-ai/setup.json')))
  assert.match(r.out, /\+ create {2}\.claude\/skill-extensions\/role-dev\.md/)
})

test('second run changes nothing (idempotent)', () => {
  const dir = project()
  setup(dir)
  const before = snapshot(dir)
  const r = setup(dir)
  assert.equal(r.status, 0, r.err)
  assert.deepEqual(snapshot(dir), before)
  assert.match(r.out, /0 change\(s\) made/)
})

test('dry run writes nothing and plans distinct ADR numbers', () => {
  const dir = project()
  const before = snapshot(dir)
  const r = setup(dir, '--dry-run')
  assert.equal(r.status, 0, r.err)
  assert.deepEqual(snapshot(dir), before)
  assert.match(r.out, /docs\/adrs\/proposed\/0001-/)
  assert.match(r.out, /docs\/adrs\/proposed\/0002-/)
  assert.match(r.out, /docs\/adrs\/proposed\/0003-/)
})

test('a user-edited extension is kept; --force overwrites it and saves a .bak', () => {
  const dir = project()
  setup(dir)
  const f = path.join(dir, '.claude/skill-extensions/role-dev.md')
  fs.writeFileSync(f, 'my rules\n')
  const r = setup(dir)
  assert.equal(read(dir, '.claude/skill-extensions/role-dev.md'), 'my rules\n')
  assert.match(r.out, /! kept {4}\.claude\/skill-extensions\/role-dev\.md/)
  const forced = setup(dir, '--force')
  assert.notEqual(read(dir, '.claude/skill-extensions/role-dev.md'), 'my rules\n')
  assert.equal(read(dir, '.claude/skill-extensions/role-dev.md.bak'), 'my rules\n')
  assert.match(forced.out, /force {3}\.claude\/skill-extensions\/role-dev\.md/)
})

test('a pre-existing extension that setup never wrote is not overwritten', () => {
  const dir = project()
  fs.mkdirSync(path.join(dir, '.claude/skill-extensions'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.claude/skill-extensions/role-tester.md'), 'existing\n')
  const r = setup(dir)
  assert.equal(read(dir, '.claude/skill-extensions/role-tester.md'), 'existing\n')
  assert.match(r.out, /! kept {4}\.claude\/skill-extensions\/role-tester\.md/)
})

test('a pristine installed file is refreshed when the template changes', () => {
  const dir = project()
  setup(dir)
  // simulate an older template: rewrite the file and the recorded hash together
  const rel = '.claude/skill-extensions/design-db.md'
  const old = 'old template\n'
  fs.writeFileSync(path.join(dir, rel), old)
  const st = JSON.parse(read(dir, '.medusa-ai/setup.json'))
  st.files[rel] = crypto.createHash('sha256').update(old).digest('hex')
  fs.writeFileSync(path.join(dir, '.medusa-ai/setup.json'), JSON.stringify(st))
  const r = setup(dir)
  assert.notEqual(read(dir, rel), old)
  assert.match(r.out, /~ update {2}\.claude\/skill-extensions\/design-db\.md/)
})

test('existing CLAUDE.md and .gitignore content is preserved; block is refreshed in place', () => {
  const dir = project()
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Mine\n\nKeep this.\n')
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules')
  setup(dir)
  let md = read(dir, 'CLAUDE.md')
  assert.match(md, /^# Mine\n\nKeep this\.\n/)
  assert.match(read(dir, '.gitignore'), /^node_modules\n[\s\S]*\.medusa-ai\/\n$/)
  // tamper inside the block; text after the block must survive and the block is restored
  md = md.replace('paths.adrs = "docs/adrs"', 'paths.adrs = "tampered"') + '\nAfter.\n'
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), md)
  setup(dir)
  const after = read(dir, 'CLAUDE.md')
  assert.match(after, /paths\.adrs = "docs\/adrs"/)
  assert.doesNotMatch(after, /tampered/)
  assert.match(after, /After\.\n$/)
  assert.equal((after.match(/aaxis-medusa:start/g) || []).length, 1)
})

test('a handwritten [ai-sdlc] block outside our markers is not duplicated', () => {
  const dir = project()
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# P\n\n```toml\n[ai-sdlc]\npaths.adrs = "docs/decisions"\n```\n')
  const r = setup(dir)
  assert.doesNotMatch(read(dir, 'CLAUDE.md'), /aaxis-medusa:start/)
  assert.match(r.out, /own \[ai-sdlc\] block/)
  // the user's paths.adrs decides where ADRs go
  assert.ok(fs.existsSync(path.join(dir, 'docs/decisions/proposed')))
  assert.ok(!fs.existsSync(path.join(dir, 'docs/adrs')))
})

test('ADRs get the next free number and are skipped when the slug already exists', () => {
  const dir = project()
  fs.mkdirSync(path.join(dir, 'docs/adrs'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docs/adrs/0007-use-postgres.md'), '# ADR-0007\n')
  fs.writeFileSync(path.join(dir, 'docs/adrs/0008-workflows-for-business-logic.md'), '# ADR-0008 mine\n')
  setup(dir)
  const proposed = fs.readdirSync(path.join(dir, 'docs/adrs/proposed')).sort()
  assert.deepEqual(proposed, ['0009-medusa-extension-strategy.md', '0010-medusa-test-harness.md'])
  assert.equal(read(dir, 'docs/adrs/0008-workflows-for-business-logic.md'), '# ADR-0008 mine\n')
  const again = setup(dir)
  assert.match(again.out, /0 change\(s\) made/)
})

test('an ADR the user accepted (moved out of proposed/) is not reinstalled', () => {
  const dir = project()
  setup(dir)
  const [f] = fs.readdirSync(path.join(dir, 'docs/adrs/proposed'))
  fs.renameSync(path.join(dir, 'docs/adrs/proposed', f), path.join(dir, 'docs/adrs', f))
  const r = setup(dir)
  assert.match(r.out, /0 change\(s\) made/)
  assert.ok(!fs.existsSync(path.join(dir, 'docs/adrs/proposed', f)))
})

test('finds the backend in a workspace and fails clearly outside a Medusa project', () => {
  const dir = project()
  const r = setup(dir)
  assert.match(r.out, /backend: {6}apps\/backend/)
  const empty = tmp()
  const bad = setup(empty)
  assert.equal(bad.status, 1)
  assert.match(bad.out, /no Medusa project found/)
})

test('reports missing dependencies without failing', () => {
  const dir = project()
  const r = setup(dir)
  assert.match(r.out, /! dep missing {2}medusa-dev/)
  assert.match(r.out, /claude mcp add --transport http medusa-docs https:\/\/docs\.medusajs\.com\/mcp/)
})

test('recognises enabled plugins and a docs MCP server', () => {
  const dir = project()
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'medusa-dev@medusa': true, 'ai-sdlc-c1@x': true } }))
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { medusa: { type: 'http', url: 'https://docs.medusajs.com/mcp' } } }))
  const r = setup(dir)
  assert.match(r.out, /= dep ok {2}medusa-dev/)
  assert.match(r.out, /= dep ok {2}ai-sdlc-c1/)
  assert.match(r.out, /= dep ok {2}medusa-docs MCP/)
})

test('every skill-extension and ADR template ships non-empty', () => {
  for (const n of EXT) assert.ok(fs.statSync(path.join(ROOT, 'templates/skill-extensions', `${n}.md`)).size > 200, n)
  for (const f of fs.readdirSync(path.join(ROOT, 'templates/adr'))) {
    const t = fs.readFileSync(path.join(ROOT, 'templates/adr', f), 'utf8')
    assert.match(t, /^# ADR-\{\{NNNN\}\}:/)
    assert.match(t, /^Harder:/m)
    assert.match(t, /^To revisit when:/m)
  }
})

test('a project .githooks dir not wired into git config is reported with the command, never run', () => {
  const dir = project()
  fs.mkdirSync(path.join(dir, '.githooks'))
  fs.writeFileSync(path.join(dir, '.githooks', 'pre-commit'), '#!/bin/sh\n')
  fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n\tbare = false\n')
  const r = setup(dir, '--no-deps')
  assert.match(r.out, /! hooks\s+.*git config core\.hooksPath \.githooks/)
  assert.doesNotMatch(fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8'), /hooksPath/)
  fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n\thooksPath = .githooks\n')
  assert.match(setup(dir, '--no-deps').out, /= hooks\s+ok/)
})

test('no .githooks dir means no hooks line', () => {
  assert.doesNotMatch(setup(project(), '--no-deps').out, /hooks /)
})
