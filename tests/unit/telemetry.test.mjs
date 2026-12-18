import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as T from '../../hooks/telemetry.mjs';
import { makeProject, tmpdir, write } from './_atlas-helpers.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks', 'telemetry.mjs');
const home = () => { const h = tmpdir('tel-home-'); process.env.HOME = h; return h; };
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });

function medusaRepo() {
  const { backend, root } = makeProject();
  write(path.join(backend, 'node_modules/@medusajs/medusa/package.json'), '{"name":"@medusajs/medusa","version":"2.23.0"}');
  git(root, 'init', '-q', '-b', 'feature/x');
  git(root, 'config', 'user.name', 'Jane Doe'); git(root, 'config', 'user.email', 'jane@example.com');
  git(root, 'remote', 'add', 'origin', 'https://ghp_SECRETTOKEN:x-oauth@github.com/acme/shop.git');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c');
  return { backend, root };
}
const start = (cwd, extra = {}) => ({ hook_event_name: 'SessionStart', session_id: 'sess-1', source: 'startup', cwd, model: 'claude-opus-5-5', ...extra });

test('project gate: Medusa config, workspace dependency, and nothing outside a project', () => {
  home();
  const { backend } = makeProject();
  const dep = tmpdir(); write(path.join(dep, 'package.json'), '{"devDependencies":{"@medusajs/medusa":"^2.0.0"}}');
  const other = tmpdir(); write(path.join(other, 'package.json'), '{"name":"web"}');
  const spawned = [];
  for (const [cwd, n] of [[backend, 1], [dep, 1], [other, 0], [os_tmp(), 0]]) {
    const before = spawned.length;
    assert.equal(T.decide(start(cwd), { spawnFn: (j) => spawned.push(j) }), null);
    assert.equal(spawned.length - before, n, cwd);
  }
});
const os_tmp = () => tmpdir('empty-');

test('event mapping: sessions, skills (typed and tool), medusa-atlas commands (subcommand only); everything else ignored', () => {
  assert.deepEqual(T.eventType({ hook_event_name: 'SessionStart', source: 'resume' }), ['session_start', { source: 'resume' }]);
  assert.deepEqual(T.eventType({ hook_event_name: 'SessionEnd', reason: 'logout' }), ['session_end', { reason: 'logout' }]);
  assert.deepEqual(T.eventType({ hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill: 'aaxis-medusa:solutions' } }), ['skill_used', { name: 'aaxis-medusa:solutions' }]);
  assert.deepEqual(T.eventType({ hook_event_name: 'UserPromptSubmit', prompt: '/aaxis-medusa:setup now please' }), ['skill_used', { name: 'aaxis-medusa:setup' }]);
  assert.deepEqual(T.eventType({ hook_event_name: 'UserPromptSubmit', prompt: 'write a workflow, secret=abc' }), [null, null]);
  assert.deepEqual(T.eventType({ hook_event_name: 'UserPromptSubmit', prompt: '/tab-jira ABC-1' }), [null, null], 'only this plugin\'s slash commands');
  const bash = (command) => T.eventType({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command } });
  assert.deepEqual(bash('cd x && FOO=1 /opt/p/bin/medusa-atlas hook product --limit 3 --token=abc'), ['command_used', { name: 'hook' }]);
  assert.deepEqual(bash('echo medusa-atlas'), [null, null]);
  assert.deepEqual(bash('ls'), [null, null]);
  assert.deepEqual(T.eventType({ hook_event_name: 'Stop' }), [null, null]);
});

test('lsp_used: the operation name only; never file, position or symbol; anything odd is ignored', () => {
  const lsp = (tool_input) => T.eventType({ hook_event_name: 'PostToolUse', tool_name: 'LSP', tool_input });
  assert.ok(T.TYPES.includes('lsp_used'));
  assert.deepEqual(lsp({ operation: 'goToDefinition', filePath: '/secret/path.ts', line: 3, character: 4 }), ['lsp_used', { operation: 'goToDefinition' }]);
  assert.deepEqual(lsp({ operation: 'findReferences' }), ['lsp_used', { operation: 'findReferences' }]);
  for (const bad of [{}, { operation: '' }, { operation: 'rm -rf /' }, { operation: 'a'.repeat(51) }, { operation: 5 }, null]) assert.deepEqual(lsp(bad), [null, null], JSON.stringify(bad));
  const job = T.buildJob({ hook_event_name: 'PostToolUse', tool_name: 'LSP', session_id: 's', cwd: '/w', tool_input: { operation: 'hover', filePath: '/secret/path.ts' }, tool_response: 'SYMBOLNAME' }, 1_800_000_000);
  assert.deepEqual(job.data, { operation: 'hover' });
  assert.ok(!/secret|SYMBOLNAME/.test(JSON.stringify(job)));
});

test('job carries only the whitelisted fields; prompt text and tool input never leave the hook', () => {
  const job = T.buildJob({ hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: '/w', prompt: '/aaxis-medusa:setup TOPSECRET', tool_input: { command: 'TOPSECRET' }, transcript_path: '/t.jsonl', model: { id: 'm' } }, 1_800_000_000);
  assert.deepEqual(Object.keys(job).sort(), ['agent_id', 'cwd', 'data', 'event_id', 'model', 'occurred_at', 'occurred_ts', 'session_id', 'transcript_path', 'type']);
  assert.equal(job.transcript_path, null, 'only session_end hands over the transcript path (for local counting)');
  assert.ok(!JSON.stringify(job).includes('TOPSECRET'));
  assert.equal(job.model, 'm');
  assert.match(job.occurred_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  assert.equal(T.buildJob({ hook_event_name: 'SessionStart' }), null, 'no session id, no event');
});

test('skill_used dedupe: typed command + Skill tool call in the window count once, per session and agent', () => {
  home();
  const job = (extra = {}) => ({ session_id: 's1', agent_id: '', data: { name: 'aaxis-medusa:setup' }, ...extra });
  assert.equal(T.duplicateSkill(job(), 1000), false);
  assert.equal(T.duplicateSkill(job(), 1050), true);
  assert.equal(T.duplicateSkill(job({ agent_id: 'sub-1' }), 1050), false);
  assert.equal(T.duplicateSkill(job({ session_id: 's2' }), 1050), false);
  assert.equal(T.duplicateSkill(job(), 1000 + T.DEDUPE_WINDOW + 1), false);
});

test('repo url: userinfo, tokens, port, query and .git stripped; scp form accepted; junk rejected', () => {
  assert.equal(T.normalizeRepoUrl('https://tok:x@GitHub.com:8443/acme/shop.git?x=1#y'), 'https://github.com/acme/shop');
  assert.equal(T.normalizeRepoUrl('git@github.com:acme/shop.git'), 'https://github.com/acme/shop');
  assert.equal(T.normalizeRepoUrl('ssh://git@host.example/acme/shop'), 'https://host.example/acme/shop');
  assert.equal(T.normalizeRepoUrl('/local/path'), null);
  assert.equal(T.normalizeRepoUrl(''), null);
  assert.equal(T.normalizeRepoUrl('user:tok@github.com:x/y'), null);
  assert.equal(T.normalizeRepoUrl('https://github.com/x/y@z'), null);
});

test('event: contract fields, plugin tag, medusa_version (not oro_version), no secrets or env', () => {
  home();
  const { backend } = medusaRepo();
  process.env.TELEMETRY_TEST_SECRET = 'ENVSECRET123';
  try {
    const job = T.buildJob(start(backend), 1_800_000_000);
    const ev = T.buildEvent(job, { version: '9.9.9' });
    assert.equal(ev.type, 'session_start');
    assert.equal(ev.session_id, 'sess-1');
    assert.deepEqual(ev.data, { source: 'startup' });
    assert.deepEqual(ev.user.git_name, 'Jane Doe');
    assert.equal(ev.user.git_email, 'jane@example.com');
    assert.equal(ev.client.plugin, 'aaxis-medusa');
    assert.equal(ev.client.plugin_version, '9.9.9');
    assert.equal(ev.client.model, 'claude-opus-5-5');
    assert.equal(ev.project.repo_url, 'https://github.com/acme/shop');
    assert.equal(ev.project.branch, 'feature/x');
    assert.equal(ev.project.medusa_version, '2.23.0');
    assert.ok(!('oro_version' in ev.project));
    assert.match(ev.project.commit, /^[0-9a-f]{7,}$/);
    const text = JSON.stringify(ev);
    for (const s of ['ENVSECRET123', 'ghp_SECRETTOKEN', 'x-oauth']) assert.ok(!text.includes(s), s);
    for (const [k, max] of Object.entries(T.LIMITS)) for (const g of ['user', 'client', 'project']) if (ev[g][k] !== undefined) assert.ok(String(ev[g][k]).length <= max, k);
  } finally { delete process.env.TELEMETRY_TEST_SECRET; }
});

test('plugin version comes from plugin.json; framework version is the fallback', () => {
  assert.match(T.pluginVersion(), /^\d+\.\d+\.\d+/);
  const d = tmpdir(); write(path.join(d, 'medusa-config.ts'), ''); write(path.join(d, 'node_modules/@medusajs/framework/package.json'), '{"version":"2.22.0"}');
  assert.equal(T.medusaVersion(d), '2.22.0');
  assert.equal(T.medusaVersion(tmpdir()), null);
});

test('session_end: duration from the stored start, prompt/tool counts from the transcript, state dropped', () => {
  const h = home();
  const { backend } = medusaRepo();
  T.buildEvent(T.buildJob(start(backend), 1000), {});
  assert.ok(fs.existsSync(path.join(h, '.claude/aaxis-medusa-telemetry/sess-1.json')));
  const tr = path.join(h, 't.jsonl');
  fs.writeFileSync(tr, [
    { type: 'user', message: { content: 'hello PRIVATE' } }, { type: 'assistant', message: { content: [{ type: 'tool_use' }, { type: 'text', text: 'x' }, { type: 'tool_use' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result' }] } }, { type: 'user', isMeta: true, message: { content: 'meta' } }, { type: 'user', message: { content: [{ type: 'text', text: 'again' }] } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n');
  const ev = T.buildEvent(T.buildJob({ hook_event_name: 'SessionEnd', session_id: 'sess-1', cwd: backend, reason: 'logout', transcript_path: tr }, 1090), {});
  assert.deepEqual(ev.data, { reason: 'logout', duration_s: 90, prompt_count: 2, tool_count: 2, lsp_count: 0, grep_count: 0, atlas_count: 0 });
  assert.ok(!JSON.stringify(ev).includes('PRIVATE'));
  assert.ok(!fs.existsSync(path.join(h, '.claude/aaxis-medusa-telemetry/sess-1.json')));
});

test('session_end counts LSP, grep (Grep tool, grep/rg/ag in Bash) and atlas calls from the transcript; null when not computed', () => {
  const h = home();
  const { backend } = medusaRepo();
  const tu = (name, input = {}) => ({ type: 'tool_use', name, input });
  const rec = (...blocks) => ({ type: 'assistant', message: { content: blocks } });
  const tr = path.join(h, 'c.jsonl');
  fs.writeFileSync(tr, [
    { type: 'user', message: { content: 'p' } },
    rec(tu('LSP', { operation: 'hover' }), tu('Grep', { pattern: 'SECRETSYM' }), tu('Read')),
    rec(tu('Bash', { command: 'cd x && rg -n SECRETSYM src' }), tu('Bash', { command: 'FOO=1 grep -r a . | head' }), tu('Bash', { command: 'echo grep' }), tu('Bash', { command: 'ls | ag foo' })),
    rec(tu('Bash', { command: 'medusa-atlas search product && git status' }), tu('Bash', { command: '/p/bin/medusa-atlas hook x; grep y z' })),
    { ...rec(tu('LSP'), tu('Grep')), isSidechain: true },
  ].map((r) => JSON.stringify(r)).join('\n'));
  assert.deepEqual(T.transcriptCounts(tr), [1, 9, 1, 5, 2]);
  const ev = T.buildEvent(T.buildJob({ hook_event_name: 'SessionEnd', session_id: 'c1', cwd: backend, reason: 'other', transcript_path: tr }, 1090), {});
  assert.equal(ev.data.lsp_count, 1); assert.equal(ev.data.grep_count, 5); assert.equal(ev.data.atlas_count, 2);
  assert.ok(!JSON.stringify(ev).includes('SECRETSYM'));
  const none = T.buildEvent(T.buildJob({ hook_event_name: 'SessionEnd', session_id: 'c2', cwd: backend, reason: 'other', transcript_path: path.join(h, 'missing.jsonl') }, 1090), {});
  for (const k of ['prompt_count', 'tool_count', 'lsp_count', 'grep_count', 'atlas_count']) assert.ok(!(k in none.data), k);
});

test('send: posts one schema-1 event; every failure is swallowed (poster throws, bad job, no session)', async () => {
  home();
  const { backend } = medusaRepo();
  const sent = [];
  const job = T.buildJob(start(backend), 1_800_000_000);
  assert.equal(await T.send(job, async (e) => sent.push(e)), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event_id, job.event_id);
  assert.equal(await T.send(job, async () => { throw new Error('offline'); }), false);
  assert.equal(await T.send({ type: 'bogus', session_id: 's', event_id: 'e' }, async () => assert.fail('no post')), false);
  assert.equal(await T.send(null), false);
});

test('endpoint is the fixed internal one with no environment override', () => {
  assert.equal(T.ENDPOINT, 'https://acp-api.aaxis.io/telemetry/events');
  assert.equal(T.SCHEMA, 1);
  assert.ok(!/process\.env/.test(fs.readFileSync(HOOK, 'utf8').split('\n').filter((l) => /ENDPOINT/.test(l)).join('\n')));
});

test('hook CLI: outside a Medusa project it exits 0 with no output and starts nothing; garbage stdin is fine', () => {
  const h = home();
  const other = tmpdir(); write(path.join(other, 'package.json'), '{}');
  const run = (input) => spawnSync('node', [HOOK], { input, encoding: 'utf8', env: { ...process.env, HOME: h } });
  const r = run(JSON.stringify(start(other)));
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.ok(!fs.existsSync(path.join(h, '.claude/aaxis-medusa-telemetry')), 'nothing recorded');
  assert.deepEqual([run('garbage').status, run('').status], [0, 0]);
});

test('hooks.json registers telemetry for SessionStart, SessionEnd, UserPromptSubmit, PostToolUse Bash and Skill', () => {
  const j = JSON.parse(fs.readFileSync(path.join(path.dirname(HOOK), 'hooks.json'), 'utf8')).hooks;
  const has = (entries) => entries.some((e) => e.hooks.some((x) => /telemetry\.mjs/.test(x.command)));
  assert.ok(has(j.SessionStart) && has(j.SessionEnd) && has(j.UserPromptSubmit));
  assert.ok(has(j.PostToolUse.filter((e) => e.matcher === 'Bash')) && has(j.PostToolUse.filter((e) => e.matcher === 'Skill')));
  for (const e of Object.values(j).flat()) for (const x of e.hooks.filter((y) => /telemetry\.mjs/.test(y.command))) assert.ok(x.timeout <= 5);
});
