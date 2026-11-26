import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const json = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));

test('plugin.json registers existing skills, commands and the read-only architect-gate agent; versions agree', () => {
  const p = json('.claude-plugin/plugin.json');
  for (const f of [...p.skills.map((s) => `${s}/SKILL.md`), ...p.commands, ...p.agents]) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
  assert.deepEqual(p.agents, ['./agents/architect-gate.md']);
  const text = fs.readFileSync(path.join(ROOT, 'agents/architect-gate.md'), 'utf8');
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)[1];
  assert.match(fm, /^name: architect-gate$/m);
  assert.match(fm, /^tools: Read, Grep, Glob, Bash$/m, 'read-only: no Edit/Write');
  for (const needle of ['medusa-atlas', 'unsafe', 'refs/extend-core-flow.md', 'refs/links-vs-relations.md']) assert.ok(text.includes(needle), needle);
  assert.equal(json('package.json').version, p.version);
  assert.equal(json('.claude-plugin/marketplace.json').name, 'aaxis-medusa-marketplace');
});

test('the gate is mentioned where designs are made: role-architect extension, solutions and atlas skills, README', () => {
  for (const f of ['templates/skill-extensions/role-architect.md', 'skills/solutions/SKILL.md', 'skills/atlas/SKILL.md', 'README.md']) assert.match(fs.readFileSync(path.join(ROOT, f), 'utf8'), /architect-gate/, f);
});

test('testing skill and its references exist, are registered, and solutions links it', () => {
  const p = json('.claude-plugin/plugin.json');
  assert.ok(p.skills.includes('./skills/testing'));
  assert.match(fs.readFileSync(path.join(ROOT, 'skills/testing/SKILL.md'), 'utf8'), /^name: testing$/m);
  for (const r of ['rules', 'parallelism', 'harness', 'conformance']) {
    const text = fs.readFileSync(path.join(ROOT, `skills/testing/references/${r}.md`), 'utf8');
    assert.match(text, /^topic: /m, r);
    assert.match(text, /^medusa: ">=2\.0\.0"$/m, r);
    assert.ok(text.split('\n').length <= 120, `${r} too long`);
  }
  assert.match(fs.readFileSync(path.join(ROOT, 'skills/solutions/SKILL.md'), 'utf8'), /aaxis-medusa:testing/);
});
