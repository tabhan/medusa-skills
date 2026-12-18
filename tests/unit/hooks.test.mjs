import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks');
let tmp, home, ws, backend, stub;

const write = (p, s = '') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'medusa-hooks-'));
  home = path.join(tmp, 'home');
  ws = path.join(tmp, 'ws');
  backend = path.join(ws, 'apps', 'backend');
  fs.mkdirSync(home, { recursive: true });
  write(path.join(ws, 'package-lock.json'), '{}');
  write(path.join(ws, 'package.json'), '{"workspaces":["apps/*"]}');
  write(path.join(backend, 'medusa-config.ts'), 'export default {}');
  write(path.join(backend, 'src/modules/blog/migrations/Migration20240101.ts'), 'old');
  write(path.join(backend, 'src/modules/blog/models/post.ts'), 'old');
  stub = path.join(tmp, 'atlas-stub.mjs');
  write(stub, `export async function indexState(){ return process.env.STUB_STATE || 'ok'; }
export async function search(root,{term}){ return { state:'ok', hits: /Workflow|productsCreated|product\\.created/.test(term) ? [{shard:'workflow',id:term,text:'stub hit',src:'src/x.ts:1'}] : [] }; }`);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function hook(name, payload, env = {}) {
  const r = spawnSync('node', [path.join(HOOKS, `${name}.mjs`)], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: { ...process.env, HOME: home, AAXIS_MEDUSA_ENFORCE: '', AAXIS_MEDUSA_ATLAS_MODULE: stub, ...env },
    encoding: 'utf8',
  });
  let out = null;
  if (r.stdout.trim()) out = JSON.parse(r.stdout);
  return { code: r.status, out, stderr: r.stderr, raw: r.stdout };
}
const hso = (r) => (r.out && r.out.hookSpecificOutput) || {};
const verdict = (r) => hso(r).permissionDecision || (hso(r).additionalContext ? 'context' : 'none');
let n = 0;
const sid = () => `s${++n}-${process.pid}`;
const edit = (s, rel, extra = {}, tool = 'Write') => ({
  session_id: s, cwd: backend, hook_event_name: 'PreToolUse', tool_name: tool,
  tool_input: { file_path: path.isAbsolute(rel) ? rel : path.join(backend, rel), content: 'x', ...extra },
});
const bash = (s, command, cwd = backend) => ({ session_id: s, cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
const landed = (s, rel, tool = 'Write') => hook('posttooluse_edit', { session_id: s, cwd: backend, hook_event_name: 'PostToolUse', tool_name: tool, tool_input: { file_path: path.join(backend, rel), content: 'x' }, tool_response: {} });
const queried = (s) => hook('posttooluse_bash', { session_id: s, cwd: backend, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'medusa-atlas search product' }, tool_response: { stdout: '' } });

// ---------- hooks.json ----------
test('hooks.json wires every event with plugin-root commands', () => {
  const j = JSON.parse(fs.readFileSync(path.join(HOOKS, 'hooks.json'), 'utf8')).hooks;
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'SubagentStart', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop']) assert.ok(j[ev], ev);
  assert.equal(j.SessionStart[0].matcher, 'startup|resume|compact|clear');
  assert.deepEqual(j.PostToolUse.map((e) => e.matcher), ['Edit|Write|MultiEdit', 'Bash', 'Skill', 'LSP']);
  assert.ok(j.SessionEnd);
  assert.deepEqual(j.PreToolUse.map((e) => e.matcher), ['Edit|Write|MultiEdit', 'Bash', 'Write|Edit|MultiEdit', 'Read|Write|Edit|MultiEdit', 'Grep|Bash']);
  for (const e of Object.values(j).flat()) for (const h of e.hooks) {
    assert.match(h.command, /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/\w+\.mjs"$/);
    assert.ok(fs.existsSync(path.join(HOOKS, h.command.match(/hooks\/(\w+\.mjs)/)[1])));
  }
});

// ---------- gate ----------
test('gate: extension files denied before an atlas query, allowed after, per session', () => {
  const files = ['src/workflows/a.ts', 'src/modules/blog/service.ts', 'src/subscribers/product-created.ts', 'src/jobs/j.ts', 'src/links/l.ts', 'src/api/store/custom/route.ts', 'src/admin/widgets/w.tsx', 'medusa-config.ts'];
  const s = sid();
  for (const f of files) {
    const r = hook('pretooluse_edit', edit(s, f));
    assert.equal(verdict(r), 'deny', f);
    assert.match(hso(r).permissionDecisionReason, /medusa-atlas search/);
  }
  // repeat: still denied (state persistence of queried=false)
  assert.equal(verdict(hook('pretooluse_edit', edit(s, files[0]))), 'deny');
  queried(s);
  for (const f of files) assert.notEqual(verdict(hook('pretooluse_edit', edit(s, f))), 'deny', f);
  // second session isolated
  assert.equal(verdict(hook('pretooluse_edit', edit(sid(), files[0]))), 'deny');
});

test('gate: suggested term derived from path and event content', () => {
  const s = sid();
  const r = hook('pretooluse_edit', edit(s, 'src/subscribers/x.ts', { content: 'export const config = { event: "product.created" }' }));
  assert.match(hso(r).permissionDecisionReason, /medusa-atlas search product\.created/);
  const r2 = hook('pretooluse_edit', edit(s, 'src/api/store/custom/[id]/route.ts'));
  assert.match(hso(r2).permissionDecisionReason, /medusa-atlas search \/store\/custom\/:id/);
});

test('gate: non-extension, excluded and out-of-project paths are allowed without a query', () => {
  const s = sid();
  for (const f of ['src/lib/x.ts', 'src/workflows/README.md', 'src/workflows/a.test.ts', 'src/api/__tests__/a.spec.ts', 'src/admin/i18n/en.json', 'package.json']) {
    assert.equal(verdict(hook('pretooluse_edit', edit(s, f))), 'none', f);
  }
  assert.equal(verdict(hook('pretooluse_edit', edit(s, '/tmp/elsewhere/src/workflows/a.ts'))), 'none');
  const outside = hook('pretooluse_edit', { ...edit(s, 'src/workflows/a.ts'), cwd: tmp, tool_input: { file_path: path.join(tmp, 'zzz/src/workflows/a.ts'), content: 'x' } });
  assert.equal(outside.out, null);
});

test('gate: an unusable (missing) index denies extension edits with the build command; non-extension files and ENFORCE=0 pass', () => {
  const r = hook('pretooluse_edit', edit(sid(), 'src/workflows/a.ts'), { STUB_STATE: 'missing' });
  assert.equal(verdict(r), 'deny');
  assert.match(hso(r).permissionDecisionReason, /medusa-atlas build/);
  assert.equal(verdict(hook('pretooluse_edit', edit(sid(), 'src/lib/a.ts'), { STUB_STATE: 'missing' })), 'none');
  assert.match(hso(hook('pretooluse_edit', edit(sid(), 'src/workflows/a.ts'), { STUB_STATE: 'missing', AAXIS_MEDUSA_ENFORCE: '0' })).additionalContext, /advisory.*medusa-atlas build/);
});
test('gate: ENFORCE=0 set by the human downgrades to advisory', () => {
  const r = hook('pretooluse_edit', edit(sid(), 'src/workflows/a.ts'), { AAXIS_MEDUSA_ENFORCE: '0' });
  assert.equal(verdict(r), 'context');
  assert.match(hso(r).additionalContext, /advisory/);
});

test('gate: migrations immutable, new migration file allowed with reminder', () => {
  const s = sid();
  const mig = 'src/modules/blog/migrations/Migration20240101.ts';
  assert.equal(verdict(hook('pretooluse_edit', edit(s, mig))), 'deny');
  assert.equal(verdict(hook('pretooluse_edit', edit(s, mig, { new_string: 'x' }, 'Edit'))), 'deny');
  assert.equal(verdict(hook('pretooluse_edit', edit(s, mig, { edits: [{ old_string: 'a', new_string: 'b' }] }, 'MultiEdit'))), 'deny');
  const fresh = hook('pretooluse_edit', edit(s, 'src/modules/blog/migrations/Migration29990101.ts'));
  assert.equal(verdict(fresh), 'context');
  assert.match(hso(fresh).additionalContext, /db:generate/);
  assert.equal(verdict(hook('pretooluse_edit', edit(s, mig), { AAXIS_MEDUSA_ENFORCE: '0' })), 'context');
});

test('gate: node_modules/@medusajs always denied, even with ENFORCE=0', () => {
  const p = path.join(ws, 'node_modules/@medusajs/core-flows/dist/x.js');
  assert.equal(verdict(hook('pretooluse_edit', edit(sid(), p))), 'deny');
  assert.equal(verdict(hook('pretooluse_edit', edit(sid(), p), { AAXIS_MEDUSA_ENFORCE: '0' })), 'deny');
});

test('gate: Claude cannot write the override switch into env/settings/rc files', () => {
  const s = sid();
  const sets = [
    ['.claude/settings.local.json', '{"env":{"AAXIS_MEDUSA_ENFORCE":"0"}}'],
    ['.env', 'AAXIS_MEDUSA_ENFORCE=0'],
    ['.env.local', 'AAXIS_MEDUSA_ENFORCE=0'],
    [path.join(home, '.bashrc'), 'export AAXIS_MEDUSA_ENFORCE=0'],
    [path.join(home, '.zshrc'), 'export AAXIS_MEDUSA_"ENFORCE"=0'],
  ];
  for (const [f, content] of sets) {
    const r = hook('pretooluse_edit', edit(s, f, { content }));
    assert.equal(verdict(r), 'deny', f);
    assert.match(hso(r).permissionDecisionReason, /human-only/);
  }
  // via Edit new_string too, and unaffected by ENFORCE=0
  assert.equal(verdict(hook('pretooluse_edit', edit(s, '.env', { new_string: 'AAXIS_MEDUSA_ENFORCE=0' }, 'Edit'), { AAXIS_MEDUSA_ENFORCE: '0' })), 'deny');
  // mentioning it in docs is fine
  assert.equal(verdict(hook('pretooluse_edit', edit(s, 'docs/notes.md', { content: 'set AAXIS_MEDUSA_ENFORCE=0 yourself' }))), 'none');
});

test('gate: allowed edit carries atlas hits, path reminders and records model change', () => {
  const s = sid();
  queried(s);
  const r = hook('pretooluse_edit', edit(s, 'src/workflows/hooks/h.ts', { content: 'createProductsWorkflow.hooks.productsCreated(async () => {})\nimport { x } from "@medusajs/utils"' }));
  assert.equal(verdict(r), 'context');
  assert.match(hso(r).additionalContext, /\[workflow\] createProductsWorkflow/);
  assert.match(hso(r).additionalContext, /\[workflow\] productsCreated/);
  assert.match(hso(r).additionalContext, /@medusajs\/framework/);
  const model = hook('pretooluse_edit', edit(s, 'src/modules/blog/models/post.ts'));
  assert.match(hso(model).additionalContext, /db:generate blog/);
  assert.ok(!fs.existsSync(path.join(home, '.claude/aaxis-medusa-hook-state', `${s}.json`)) || JSON.parse(fs.readFileSync(path.join(home, '.claude/aaxis-medusa-hook-state', `${s}.json`), 'utf8')).model_changed.length === 0, 'PreToolUse must not record');
  landed(s, 'src/modules/blog/models/post.ts');
  const st = JSON.parse(fs.readFileSync(path.join(home, '.claude/aaxis-medusa-hook-state', `${s}.json`), 'utf8'));
  assert.deepEqual(st.model_changed, ['blog']);
  assert.match(hso(hook('pretooluse_edit', edit(s, 'src/api/store/x/route.ts'))).additionalContext, /zod/);
  assert.match(hso(hook('pretooluse_edit', edit(s, 'src/admin/widgets/w.tsx'))).additionalContext, /defineWidgetConfig/);
  assert.match(hso(hook('pretooluse_edit', edit(s, 'medusa-config.ts'))).additionalContext, /--shard modules/);
});

test('gate: inert outside a Medusa project; malformed stdin swallowed', () => {
  const r = hook('pretooluse_edit', { session_id: 'x', cwd: tmp, tool_name: 'Write', tool_input: { file_path: path.join(tmp, 'src/workflows/a.ts'), content: 'x' } });
  assert.equal(r.out, null);
  for (const name of ['sessionstart', 'userpromptsubmit', 'subagentstart', 'pretooluse_edit', 'pretooluse_bash', 'posttooluse_bash', 'stop']) {
    for (const bad of ['not json{', '', '[]', 'null']) {
      const x = hook(name, bad);
      assert.equal(x.code, 0, `${name} ${bad}`);
      assert.equal(x.raw.trim(), '', `${name} ${bad}`);
    }
  }
});

test('gate works from the workspace root cwd (backend discovered under apps/)', () => {
  const r = hook('pretooluse_edit', { session_id: sid(), cwd: ws, tool_name: 'Write', tool_input: { file_path: 'apps/backend/src/workflows/a.ts', content: 'x' } });
  assert.equal(verdict(r), 'deny');
});

// ---------- bash guard ----------
const DENY = [
  'npx medusa db:reset', 'npx medusa db:reset --execute-all-migrations', 'yarn medusa db:drop', 'npm run db:reset',
  'dropdb medusa-store', 'dro""pdb medusa-store', "dro'p'db x", 'dr\\opdb x',
  'psql -c "DROP DATABASE medusa"', 'psql $DATABASE_URL -c "drop table product"', 'psql -c "TRUNCATE product"',
  'psql -c "DELETE FROM product"', 'psql -c "delete   from product where 1=1"', 'psql -c "UPDATE product SET title=1"',
  'psql -c "INSERT INTO region VALUES (1)"', 'psql -c "ALTER TABLE x ADD y int"', 'psql -c "CREATE TABLE z(a int)"',
  "psql -c 'DEL''ETE FROM product'", 'echo "DELETE FROM product" | psql', 'docker exec db psql -U u -c "drop schema public cascade"',
  'psql -f /nonexistent/reset.sql', 'pgcli -c "update a set b=1"',
  'docker compose down -v', 'docker-compose down --volumes', 'docker compose -f x.yml down --remove-orphans -v', 'docker volume rm medusa_pg', 'docker volume prune',
  'sed -i s/a/b/ src/modules/blog/migrations/Migration1.ts', "'sed' -i 's/a/b/' src/modules/blog/migrations/M.ts", 's""ed -i s/a/b/ migrations/M.ts',
  'perl -pi -e s/a/b/ src/modules/blog/migrations/M.ts', 'echo x > src/modules/blog/migrations/M.ts', 'echo x >> node_modules/@medusajs/core-flows/dist/a.js',
  'cat a | tee src/modules/blog/migrations/M.ts', 'rm src/modules/blog/migrations/Migration1.ts', 'rm -rf src/modules/*/migrations', 'r""m -rf src/modules/blog/migrations',
  'mv src/modules/blog/migrations/a.ts /tmp/', 'cp /tmp/x.js node_modules/@medusajs/core-flows/dist/a.js', 'rm -rf node_modules/@medusajs/core-flows',
  'cd x && rm migrations/a.ts', 'node -e "fs.writeFileSync(\'src/modules/blog/migrations/a.ts\',\'\')"',
  'AAXIS_MEDUSA_ENFORCE=0 npx medusa db:migrate', 'export AAXIS_MEDUSA_ENFORCE=0', 'export AAXIS_MEDUSA_"ENFORCE"=0', 'env AAXIS_MEDUSA_ENFORCE=0 ls',
  'echo AAXIS_MEDUSA_ENFORCE=0 >> .env', "printf 'AAXIS_MEDUSA_ENF''ORCE=0' >> ~/.bashrc", 'sed -i "s/^/AAXIS_MEDUSA_ENFORCE=0/" .env',
  'ls; export AAXIS_MEDUSA_ENFORCE=0', 'declare -x AAXIS_MEDUSA_ENFORCE=0',
];
const ALLOW = [
  'npx medusa db:migrate', 'npx medusa db:generate blog', 'npx medusa db:sync-links', 'npx medusa exec src/scripts/import.ts',
  'psql -c "select 1"', 'psql $DATABASE_URL -c "SELECT id, created_at FROM product LIMIT 5"', 'psql -c "select * from product where updated_at > now()"',
  'docker compose up -d', 'docker compose down', 'docker volume ls', 'docker ps',
  'ls src/modules/blog/migrations', 'cat src/modules/blog/migrations/Migration1.ts', 'grep -rn createProductsWorkflow node_modules/@medusajs/core-flows/dist > /tmp/o.txt',
  'rm -rf /tmp/x; cat migrations/a.ts', 'cp src/modules/blog/migrations/a.ts /tmp/a.ts', 'git commit -m "fix migrations ordering"',
  'echo $AAXIS_MEDUSA_ENFORCE', 'grep AAXIS_MEDUSA_ENFORCE README.md', 'npm run build', 'medusa-atlas search product', 'git log --oneline',
];

test('bash guard: deny table', () => {
  for (const cmd of DENY) {
    const r = hook('pretooluse_bash', bash(sid(), cmd));
    assert.equal(verdict(r), 'deny', cmd);
  }
});

test('bash guard: allow table', () => {
  for (const cmd of ALLOW) {
    const r = hook('pretooluse_bash', bash(sid(), cmd));
    assert.notEqual(verdict(r), 'deny', cmd);
    assert.notEqual(verdict(r), 'ask', cmd);
  }
});

test('bash guard: db:rollback asks; ENFORCE=0 turns denials advisory but not override attempts', () => {
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'npx medusa db:rollback blog'))), 'ask');
  const adv = hook('pretooluse_bash', bash(sid(), 'npx medusa db:reset'), { AAXIS_MEDUSA_ENFORCE: '0' });
  assert.equal(verdict(adv), 'context');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'export AAXIS_MEDUSA_ENFORCE=0'), { AAXIS_MEDUSA_ENFORCE: '0' })), 'deny');
});

test('bash guard: psql -f reads the script', () => {
  write(path.join(backend, 'ro.sql'), 'select 1;');
  write(path.join(backend, 'rw.sql'), 'DELETE FROM product;');
  assert.notEqual(verdict(hook('pretooluse_bash', bash(sid(), 'psql -f ro.sql'))), 'deny');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'psql -f rw.sql'))), 'deny');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'psql < rw.sql'))), 'deny');
});

test('bash guard: db:migrate advises db:generate when models changed', () => {
  const s = sid();
  queried(s);
  hook('pretooluse_edit', edit(s, 'src/modules/blog/models/post.ts'));
  landed(s, 'src/modules/blog/models/post.ts');
  const r = hook('pretooluse_bash', bash(s, 'npx medusa db:migrate'));
  assert.match(hso(r).additionalContext, /db:generate/);
  hook('posttooluse_bash', { session_id: s, cwd: backend, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npx medusa db:generate blog' }, tool_response: {} });
  assert.equal(hook('pretooluse_bash', bash(s, 'npx medusa db:migrate')).out, null);
});

test('bash guard: inert outside Medusa project', () => {
  assert.equal(hook('pretooluse_bash', bash(sid(), 'npx medusa db:reset', tmp)).out, null);
});

// ---------- pattern kills ----------
const KILL_DENY = [
  'pkill node', 'pkill -f "medusa develop"', 'pkill -9 -f "next dev"', 'sudo pkill -f medusa', 'killall node', 'killall -9 node', 'killall5',
  '/usr/bin/pkill -f x', 'cd /tmp && pkill -f "next start"', 'echo done; killall node', 'sh -c "pkill -f medusa"', 'bash -c \'killall node\'',
  'env FOO=1 pkill node', 'xargs pkill -f', 'docker exec web pkill node',
  'fuser -k 9000/tcp', 'fuser -km /tmp', 'fuser -v -k 9000/tcp', 'fuser -ak 9000/tcp', 'fuser --kill 9000/tcp', 'sudo fuser -k -n tcp 9000',
  'kill $(pgrep -f medusa)', 'kill -9 $(pgrep -f "next dev")', 'kill `pgrep -f medusa`', 'kill -9 `pgrep node`', 'kill -TERM "$(pgrep node)"',
  'kill $(pidof node)', 'kill $(ps aux | grep medusa | awk \'{print $2}\')', 'kill $(lsof -t -i:9000)',
  'pgrep -f medusa | xargs kill', 'pgrep -f medusa | xargs kill -9', 'ps aux | grep "medusa develop" | awk \'{print $2}\' | xargs kill -9',
  'ps -ef | grep next | xargs -r kill', 'pgrep node | xargs -n1 kill',
];
const KILL_ALLOW = [
  'kill 1234', 'kill -9 1234', 'kill -TERM 1234 5678', 'kill -- -1234', 'kill -9 -- -1234', 'kill $(cat .run/own.pid)', 'kill -9 $(cat /tmp/wt/backend.pid)',
  'kill `cat .run/own.pid`', 'cat pids.txt | xargs kill', 'echo 1 2 | xargs kill', 'readlink /proc/1234/cwd',
  'grep killall file', 'grep -rn pkill src', 'echo pkill', 'echo "never use killall node"', 'cat killall.md', 'ls pkill-notes',
  'git log --grep pkill', 'git commit -m "docs: never pkill -f medusa; no fuser -k either"', 'git log --oneline',
  'fuser 9000/tcp', 'fuser -v 9000/tcp', 'fuser -n tcp 9000', 'pgrep -f medusa', 'ps aux | grep medusa', 'kill 1234 && echo $(pgrep -c node)',
];

test('bash guard: pattern kills are denied with guidance', () => {
  for (const cmd of KILL_DENY) {
    const r = hook('pretooluse_bash', bash(sid(), cmd));
    assert.equal(verdict(r), 'deny', cmd);
    const why = hso(r).permissionDecisionReason;
    assert.match(why, /readlink \/proc\/<pid>\/cwd/, cmd);
    assert.match(why, /\.run\/\*\.pid/, cmd);
    assert.match(why, /exact PID or process group/, cmd);
  }
});

test('bash guard: exact-PID kills and text that merely mentions the words are allowed', () => {
  for (const cmd of KILL_ALLOW) {
    const r = hook('pretooluse_bash', bash(sid(), cmd));
    assert.notEqual(verdict(r), 'deny', cmd);
    assert.notEqual(verdict(r), 'ask', cmd);
  }
});

test('bash guard: pattern kill honours ENFORCE=0 (advisory) and is inert outside a Medusa project', () => {
  const adv = hook('pretooluse_bash', bash(sid(), 'pkill -f "medusa develop"'), { AAXIS_MEDUSA_ENFORCE: '0' });
  assert.equal(verdict(adv), 'context');
  assert.match(hso(adv).additionalContext, /readlink \/proc/);
  assert.equal(hook('pretooluse_bash', bash(sid(), 'pkill node', tmp)).out, null);
});

// ---------- posttooluse ----------
test('posttooluse marks queried for atlas commands (success and exit 5), not for others', () => {
  const stateFile = (s) => path.join(home, '.claude/aaxis-medusa-hook-state', `${s}.json`);
  const post = (s, command, event = 'PostToolUse', error) => hook('posttooluse_bash', { session_id: s, cwd: backend, hook_event_name: event, tool_name: 'Bash', tool_input: { command }, tool_response: {}, error });
  let s = sid();
  post(s, 'medusa-atlas search product');
  assert.equal(JSON.parse(fs.readFileSync(stateFile(s), 'utf8')).queried, true);
  s = sid(); post(s, 'node /x/atlas/cli.mjs hook productsCreated');
  assert.equal(JSON.parse(fs.readFileSync(stateFile(s), 'utf8')).queried, true);
  s = sid(); post(s, 'cd apps/backend && medusa-atlas route "POST /admin/products" --json');
  assert.equal(JSON.parse(fs.readFileSync(stateFile(s), 'utf8')).queried, true);
  s = sid(); post(s, 'medusa-atlas workflow zzz', 'PostToolUseFailure', 'Exit code 5');
  assert.equal(JSON.parse(fs.readFileSync(stateFile(s), 'utf8')).queried, true);
  s = sid(); post(s, 'medusa-atlas search x', 'PostToolUseFailure', 'Exit code 3');
  assert.ok(!fs.existsSync(stateFile(s)) || JSON.parse(fs.readFileSync(stateFile(s), 'utf8')).queried === false);
  s = sid(); post(s, 'medusa-atlas build'); post(s, 'ls -la'); post(s, 'echo medusa-atlas');
  assert.ok(!fs.existsSync(stateFile(s)) || JSON.parse(fs.readFileSync(stateFile(s), 'utf8')).queried === false);
  // queried unlocks the gate end to end
  s = sid();
  assert.equal(verdict(hook('pretooluse_edit', edit(s, 'src/workflows/a.ts'))), 'deny');
  post(s, 'medusa-atlas search workflow');
  assert.notEqual(verdict(hook('pretooluse_edit', edit(s, 'src/workflows/a.ts'))), 'deny');
});

test('posttooluse hints rebuild after install/db:generate only when stale', () => {
  const p = (s) => ({ session_id: s, cwd: backend, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm install foo' }, tool_response: {} });
  assert.equal(hook('posttooluse_bash', p(sid())).out, null);
  assert.match(hso(hook('posttooluse_bash', p(sid()), { STUB_STATE: 'stale' })).additionalContext, /medusa-atlas build/);
});

// ---------- nudge ----------
const prompt = (s, text) => hook('userpromptsubmit', { session_id: s, cwd: backend, hook_event_name: 'UserPromptSubmit', prompt: text });

test('nudge scoring', () => {
  const r = prompt(sid(), 'add a subscriber that logs when a product is created');
  assert.equal(verdict(r), 'context');
  assert.match(hso(r).additionalContext, /medusa-atlas search subscriber/);
  assert.match(hso(r).additionalContext, /medusa-dev:building-with-medusa/);
  assert.match(hso(prompt(sid(), 'add an admin widget on the product details page')).additionalContext, /building-admin-dashboard-customizations/);
  for (const t of ['commit this', 'git push the workflow changes', 'what can you do with hooks in Claude Code', 'fix typo in readme', 'rename the variable']) {
    assert.equal(prompt(sid(), t).out, null, t);
  }
  assert.equal(prompt(sid(), 'product').out, null); // 2 < 3
});

test('nudge: queried session, low-score prompt is silent', () => {
  const s = sid();
  queried(s);
  assert.equal(prompt(s, 'tweak the product price copy').out, null); // 2+2 = 4 < 6
  assert.equal(verdict(prompt(s, 'create a workflow with a step and a hook for cart')), 'context');
});

// ---------- session / subagent / stop ----------
test('sessionstart context: index state, routing, missing deps; inert outside project', () => {
  const r = hook('sessionstart', { session_id: sid(), cwd: backend, hook_event_name: 'SessionStart', source: 'startup' });
  const ctx = hso(r).additionalContext;
  assert.match(ctx, /atlas index: fresh/);
  assert.match(ctx, /medusa-dev:building-with-medusa/);
  assert.match(ctx, /medusa-docs/);
  assert.ok(ctx.length <= 1500);
  assert.match(ctx, /Missing dependencies/);
  assert.match(hso(hook('sessionstart', { session_id: sid(), cwd: backend }, { STUB_STATE: 'missing' })).additionalContext, /MISSING.*medusa-atlas build/);
  assert.equal(hook('sessionstart', { session_id: sid(), cwd: tmp }).out, null);
  // deps present -> no warning
  write(path.join(home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'medusa-dev@medusa-agent-skills': true } }));
  write(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { 'medusa-docs': { type: 'http', url: 'https://docs.medusajs.com/mcp' } } }));
  assert.doesNotMatch(hso(hook('sessionstart', { session_id: sid(), cwd: backend })).additionalContext, /Missing dependencies/);
  fs.rmSync(path.join(home, '.claude/settings.json'));
  fs.rmSync(path.join(ws, '.mcp.json'));
});

test('subagentstart injects the rules (<=1KB)', () => {
  const r = hook('subagentstart', { session_id: sid(), cwd: backend, hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'general-purpose' });
  const ctx = hso(r).additionalContext;
  assert.equal(hso(r).hookEventName, 'SubagentStart');
  assert.match(ctx, /medusa-atlas search/);
  assert.match(ctx, /@medusajs\/framework/);
  assert.ok(ctx.length <= 1000);
  assert.equal(hook('subagentstart', { session_id: sid(), cwd: tmp }).out, null);
});

test('stop: blocks once for ungenerated model change, never twice, otherwise reminds once', () => {
  const stop = (s, active = false) => hook('stop', { session_id: s, cwd: backend, hook_event_name: 'Stop', stop_hook_active: active });
  let s = sid();
  assert.equal(stop(s).out, null); // no edits
  queried(s);
  hook('pretooluse_edit', edit(s, 'src/modules/blog/models/post.ts'));
  landed(s, 'src/modules/blog/models/post.ts');
  assert.equal(stop(s, true).out?.decision, undefined); // stop_hook_active -> never block
  const b = stop(s);
  assert.equal(b.out.decision, 'block');
  assert.match(b.out.reason, /db:generate blog/);
  assert.equal(stop(s).out?.decision, undefined); // second time never blocks
  s = sid(); queried(s);
  hook('pretooluse_edit', edit(s, 'src/workflows/a.ts'));
  landed(s, 'src/workflows/a.ts');
  assert.match(stop(s).out.systemMessage, /test:integration:http/);
  assert.equal(stop(s).out, null); // reminded already
});

// =====================================================================================================
// Review fixes (B1, B2, S1-S7, nits). Threat model: accident-proofing, see docs/design.md 6.0.
// =====================================================================================================
const stateOf = (s) => JSON.parse(fs.readFileSync(path.join(home, '.claude/aaxis-medusa-hook-state', `${s}.json`), 'utf8'));
const post = (s, command, event = 'PostToolUse', error) => hook('posttooluse_bash', { session_id: s, cwd: backend, hook_event_name: event, tool_name: 'Bash', tool_input: { command }, tool_response: {}, error });
const bv = (cmd, cwd = backend) => verdict(hook('pretooluse_bash', bash(sid(), cmd, cwd)));

test('B1: shell writes to extension-point files go through the atlas gate', () => {
  write(path.join(backend, 'src/modules/blog/migrations/.keep'), '');
  const cmds = [
    'echo x > src/workflows/a.ts', 'echo x >> src/subscribers/a.ts', 'echo x >| src/jobs/a.ts', 'cat a | tee src/links/l.ts',
    'sed -i s/a/b/ src/api/store/route.ts', 'cp /tmp/x src/workflows/a.ts', 'cp -t src/workflows /tmp/x', 'mv /tmp/x src/modules/blog/service.ts',
    'install /tmp/x src/admin/w.tsx', 'cat > src/workflows/a.ts <<EOF\nexport const x = 1\nEOF', 'echo x > medusa-config.mjs', 'echo x > medusa-config.cjs',
    'cd src/workflows && echo x > a.ts', 'cp /tmp/x src/workflows/',
  ];
  for (const cmd of cmds) {
    const r = hook('pretooluse_bash', bash(sid(), cmd));
    assert.equal(verdict(r), 'deny', cmd);
    assert.match(hso(r).permissionDecisionReason, /medusa-atlas search/, cmd);
  }
  for (const cmd of ['echo x > /tmp/a.ts', 'echo x > src/workflows/README.md', 'cat src/workflows/a.ts', 'echo x > src/lib/a.ts', 'cp src/workflows/a.ts /tmp/']) assert.notEqual(bv(cmd), 'deny', cmd);
  // unlocked after a real query; index missing never blocks; ENFORCE=0 is advisory
  const s = sid(); queried(s);
  assert.notEqual(verdict(hook('pretooluse_bash', bash(s, 'echo x > src/workflows/a.ts'))), 'deny');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'echo x > src/workflows/a.ts'), { STUB_STATE: 'missing' })), 'none');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'echo x > src/workflows/a.ts'), { AAXIS_MEDUSA_ENFORCE: '0' })), 'context');
});

test('B2: the override switch cannot be written into settings (JSON-decoded), .env*, .envrc; docs may mention it', () => {
  const s = sid();
  const deny = (f, content, extra = {}, tool = 'Write') => assert.equal(verdict(hook('pretooluse_edit', edit(s, f, { content, ...extra }, tool))), 'deny', `${f} ${content}`);
  deny('.claude/settings.local.json', '{"env":{"AAXIS_MEDUSA_\\u0045NFORCE":"0"}}');
  deny('.claude/settings.json', '{"env":{"AAXIS_MEDUSA_ENFORCE":"0"}}');
  deny('settings.custom.json', '{"a":{"b":{"AAXIS_MEDUSA_ENFORCE":"0"}}}');
  deny('.envrc', 'export AAXIS_MEDUSA_ENFORCE=0');
  deny('.env.production', 'AAXIS_MEDUSA_ENFORCE=0');
  // Edit producing the key in an existing settings file (file read, replacement applied, JSON decoded)
  write(path.join(backend, '.claude/settings.json'), '{"env":{"A":"1"}}');
  assert.equal(verdict(hook('pretooluse_edit', edit(s, '.claude/settings.json', { content: undefined, old_string: '"A":"1"', new_string: '"A":"1","AAXIS_MEDUSA_\\u0045NFORCE":"0"' }, 'Edit'))), 'deny');
  for (const [f, content] of [['docs/notes.md', 'set AAXIS_MEDUSA_ENFORCE=0 yourself'], ['.claude/settings.json', '{"env":{"A":"1"},"note":"AAXIS_MEDUSA_ENFORCE is human only"}'], ['src/lib/enforce.ts', 'process.env.AAXIS_MEDUSA_ENFORCE']]) {
    assert.notEqual(verdict(hook('pretooluse_edit', edit(s, f, { content }))), 'deny', f);
  }
  // Bash: never write .claude/settings*.json at all
  for (const cmd of ['echo {} > .claude/settings.local.json', 'jq . a > t && mv t .claude/settings.json', 'cp /tmp/s .claude/settings.local.json', 'cat > .claude/settings.json <<EOF\n{}\nEOF', 'sed -i s/a/b/ .claude/settings.json', 'tee .claude/settings.json < x']) {
    const r = hook('pretooluse_bash', bash(sid(), cmd));
    assert.equal(verdict(r), 'deny', cmd);
    assert.match(hso(r).permissionDecisionReason, /human|ask/i, cmd);
  }
  for (const cmd of ['echo "set AAXIS_MEDUSA_ENFORCE=0 yourself" >> docs/notes.md', 'grep AAXIS_MEDUSA_ENFORCE docs/notes.md', 'cat .claude/settings.json', 'jq .env .claude/settings.json', 'git commit -m "document AAXIS_MEDUSA_ENFORCE"']) assert.notEqual(bv(cmd), 'deny', cmd);
});

test('S1: path checks use the realpath of the nearest existing ancestor', () => {
  const link = path.join(backend, 'wf-link');
  fs.rmSync(link, { force: true, recursive: true });
  fs.mkdirSync(path.join(backend, 'src/workflows'), { recursive: true });
  fs.symlinkSync(path.join(backend, 'src/workflows'), link);
  const s = sid();
  assert.equal(verdict(hook('pretooluse_edit', edit(s, 'wf-link/a.ts'))), 'deny');
  assert.equal(verdict(hook('pretooluse_edit', edit(s, 'src/../src/workflows/a.ts'))), 'deny');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'echo x > wf-link/a.ts'))), 'deny');
  const mlink = path.join(backend, 'mig-link');
  fs.rmSync(mlink, { force: true, recursive: true });
  fs.symlinkSync(path.join(backend, 'src/modules/blog/migrations'), mlink);
  assert.equal(verdict(hook('pretooluse_edit', edit(s, 'mig-link/Migration20240101.ts'))), 'deny');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'rm mig-link/Migration20240101.ts'))), 'deny');
  const nlink = path.join(backend, 'nm-link');
  fs.rmSync(nlink, { force: true, recursive: true });
  fs.mkdirSync(path.join(ws, 'node_modules/@medusajs/core-flows'), { recursive: true });
  fs.symlinkSync(path.join(ws, 'node_modules/@medusajs/core-flows'), nlink);
  assert.equal(verdict(hook('pretooluse_edit', edit(s, 'nm-link/x.js'))), 'deny');
  for (const l of [link, mlink, nlink]) fs.unlinkSync(l); // Node 24: rmSync on a symlink-to-dir throws ERR_FS_EISDIR
});

test('S2: only a real atlas query (command word + query subcommand + term) sets queried', () => {
  const unlocked = (cmd, event = 'PostToolUse', error) => { const s = sid(); post(s, cmd, event, error); return fs.existsSync(path.join(home, '.claude/aaxis-medusa-hook-state', `${s}.json`)) && stateOf(s).queried === true; };
  for (const cmd of ['echo medusa-atlas search product', 'grep medusa-atlas README.md', 'medusa-atlas --help', 'medusa-atlas status', 'medusa-atlas build', 'medusa-atlas search', 'medusa-atlas search --json',
    'medusa-atlas build --project x && echo search product', 'cat docs/medusa-atlas-search.md', 'medusa-atlas show workflow']) assert.equal(unlocked(cmd), false, cmd);
  for (const cmd of ['medusa-atlas search product', 'medusa-atlas workflow create', 'npx medusa-atlas hook productsCreated --json', '${CLAUDE_PLUGIN_ROOT}/bin/medusa-atlas route "POST /admin/products"',
    'cd src && medusa-atlas event product.created', 'node /x/atlas/cli.mjs show workflow create-products', 'AAXIS=1 medusa-atlas search --limit 5 cart']) assert.equal(unlocked(cmd), true, cmd);
  assert.equal(unlocked('medusa-atlas search zzz', 'PostToolUseFailure', 'Exit code 5'), true);
  assert.equal(unlocked('medusa-atlas search zzz', 'PostToolUseFailure', 'Exit code 2'), false);
});

test('S3: concurrent hooks never lose state updates; writes are atomic', async () => {
  const { spawn } = await import('node:child_process');
  const s = sid();
  const run = (name, payload) => new Promise((res) => {
    const p = spawn('node', [path.join(HOOKS, `${name}.mjs`)], { env: { ...process.env, HOME: home, AAXIS_MEDUSA_ATLAS_MODULE: stub } });
    p.stdin.end(JSON.stringify(payload)); p.on('close', res);
  });
  const jobs = [];
  for (let i = 0; i < 6; i++) {
    jobs.push(run('posttooluse_bash', { session_id: s, cwd: backend, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: `medusa-atlas search term${i}` }, tool_response: {} }));
    jobs.push(run('posttooluse_edit', { session_id: s, cwd: backend, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: path.join(backend, `src/workflows/w${i}.ts`) }, tool_response: {} }));
  }
  jobs.push(run('posttooluse_edit', { session_id: s, cwd: backend, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: path.join(backend, 'src/modules/blog/models/post.ts') }, tool_response: {} }));
  await Promise.all(jobs);
  const st = stateOf(s);
  assert.equal(st.queried, true);
  assert.equal(st.queries.length, 6);
  assert.equal(st.edits.length, 7);
  assert.deepEqual(st.model_changed, ['blog']);
  assert.deepEqual(fs.readdirSync(path.join(home, '.claude/aaxis-medusa-hook-state')).filter((f) => f.startsWith(s) && f !== `${s}.json`), []);
});

test('S4: routine commands are never denied', () => {
  write(path.join(backend, 'docs/migrations.md'), '');
  for (const cmd of [
    'git commit -m "remove db:reset and dropdb from docs"', "git commit -m 'db:reset'", "grep -rn 'db:reset|dropdb|DROP TABLE' .", "rg 'db:reset|dropdb' src", 'git log --grep=db:reset',
    `psql -c "select id from product where title ilike '%drop shipping%'"`, `psql -c "select 'DELETE FROM x; drop table y'"`, `psql "$DATABASE_URL" -c "SELECT count(*) FROM product -- drop table x"`,
    "psql <<'EOF'\nselect 1;\nselect * from product;\nEOF", 'echo "select 1" | psql',
    'git checkout -b feature/migrations-cleanup', 'git restore src/modules/blog/migrations/Migration20240101.ts', 'git stash push src/modules/blog/migrations', 'git checkout -- src/modules/blog/migrations',
    'mv docs/migrations.md docs/db.md', 'python3 x.py --format json src/modules/blog/migrations', `node -e "console.log(require('fs').readdirSync('src/modules/blog/migrations'))"`,
    'docker compose down && docker run -v ./x:/y alpine ls', 'grep foo src 2>/dev/null', 'rm -rf node_modules', 'rm -rf dist .medusa', 'sed -i s/migrations/x/ docs/a.md',
    'find src -name "*.tmp" -delete', 'find . -name "*.log" -delete', 'docker compose up -d', 'docker compose rm -f db', 'docker volume ls', 'cp src/modules/blog/migrations/*.ts /tmp/',
    'ls src/modules/blog/migrations 2>&1 | head', 'echo "rm -rf src/modules/blog/migrations"', 'cat docs/migrations.md > /tmp/x.md',
  ]) { const v = bv(cmd.replace(/\\n/g, '\n')); assert.ok(v !== 'deny' && v !== 'ask', `${cmd} -> ${v}`); }
  // SQL statements are matched as statements, not as substrings
  for (const cmd of [`psql -c "DELETE FROM product"`, `psql -c "select 1; drop table x"`, `psql -c "  Truncate product"`, `psql -c "WITH d AS (DELETE FROM a RETURNING *) SELECT 1"`]) assert.equal(bv(cmd), 'deny', cmd);
});

test('S5: cheap bypasses closed; unverifiable psql input asks; volume wipers denied', () => {
  for (const cmd of [
    'cd src/modules/blog/migrations && rm Migration20240101.ts', 'cd src/modules/blog/migrations && rm -f *', 'cd src/modules/blog && cd migrations && rm -rf .',
    'find src/modules -name "*.ts" -delete', 'find src/modules/blog/migrations -type f -delete', 'find src/modules/blog -exec rm {} +', 'rm -rf src/modules/blog', 'rm -rf src/modules/*', 'rm -rf src',
    'cp -t src/modules/blog/migrations /tmp/x.ts', 'cp --target-directory=src/modules/blog/migrations /tmp/x.ts', 'echo x >| src/modules/blog/migrations/Migration20240101.ts',
    'bash -c "rm src/modules/blog/migrations/Migration20240101.ts"', 'sudo rm src/modules/blog/migrations/Migration20240101.ts', 'git rm src/modules/blog/migrations/Migration20240101.ts',
    'docker compose rm -v db', 'docker-compose rm -fv db', 'docker system prune --volumes', 'docker system prune -a --volumes', 'docker volume rm x', 'docker volume prune',
    'docker compose exec backend npx medusa db:reset', 'env FOO=1 npx medusa db:reset', "bash -c 'npx medusa db:drop'",
  ]) assert.equal(bv(cmd), 'deny', cmd);
  for (const cmd of [
    'cat x.sql | psql', 'psql -c "$(cat x.sql)"', 'echo ZGVsZXRl | base64 -d | psql', `psql -c "\\i /tmp/x.sql"`, `psql -c "COPY product FROM '/tmp/x.csv'"`,
    'cat y | docker exec -i db psql -U u', 'curl -s http://x/y.sql | psql', 'pg_restore --clean -d x dump', 'psql <<< "\\i /tmp/x.sql"',
  ]) assert.equal(bv(cmd), 'ask', cmd);
  assert.notEqual(bv('pg_restore -Fc -l dump'), 'ask');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'cat x.sql | psql'), { AAXIS_MEDUSA_ENFORCE: '0' })), 'context');
});

test('S6: project detection stops at the first project boundary', () => {
  const outer = path.join(tmp, 'outer');
  write(path.join(outer, 'medusa-config.ts'), 'export default {}');
  write(path.join(outer, 'inner/.git/HEAD'), 'ref');
  write(path.join(outer, 'inner/sub/a.ts'), '');
  write(path.join(outer, 'locked/package-lock.json'), '{}');
  write(path.join(outer, 'locked/x/y.ts'), '');
  const evil = (cwd) => hook('pretooluse_bash', bash(sid(), 'npx medusa db:reset', cwd)).out;
  assert.equal(evil(path.join(outer, 'inner/sub')), null, 'stops at .git');
  assert.equal(evil(path.join(outer, 'locked/x')), null, 'stops at lockfile');
  assert.equal(hook('pretooluse_edit', { session_id: sid(), cwd: path.join(outer, 'inner'), tool_name: 'Write', tool_input: { file_path: path.join(outer, 'inner/src/workflows/a.ts'), content: 'x' } }).out, null);
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'npx medusa db:reset', outer))), 'deny');
  // monorepo: cwd in a sibling workspace is found through the workspace root, cwd above the backend too
  write(path.join(ws, 'tools/x/a.ts'), '');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'npx medusa db:reset', path.join(ws, 'tools/x')))), 'deny');
  assert.equal(verdict(hook('pretooluse_bash', bash(sid(), 'npx medusa db:reset', ws))), 'deny');
});

test('S7: model_changed is recorded only when the edit landed; db:generate clears by dir name or module key', () => {
  write(path.join(backend, 'src/modules/loyalty-points/index.ts'), 'import { Module } from "@medusajs/framework/utils"\nexport const LOYALTY_MODULE = "loyalty"\nexport default Module(LOYALTY_MODULE, { service: X })');
  const s = sid(); queried(s);
  // a denied / not-yet-run edit records nothing
  const denied = hook('pretooluse_edit', edit(sid(), 'src/modules/blog/models/post.ts'));
  assert.equal(verdict(denied), 'deny');
  const pre = hook('pretooluse_edit', edit(s, 'src/modules/blog/models/post.ts'));
  assert.notEqual(verdict(pre), 'deny');
  assert.deepEqual(loadModelChanged(s), []);
  landed(s, 'src/modules/blog/models/post.ts');
  landed(s, 'src/modules/loyalty-points/models/point.ts');
  assert.deepEqual(stateOf(s).model_changed.sort(), ['blog', 'loyalty-points']);
  const gen = (c) => post(s, c);
  gen('npx medusa db:generate loyaltyModule');
  assert.deepEqual(stateOf(s).model_changed, ['blog']);
  gen('npx medusa db:generate blog');
  assert.deepEqual(stateOf(s).model_changed, []);
  landed(s, 'src/modules/loyalty-points/models/point.ts');
  gen('npx medusa db:generate loyalty'); // module key from index.ts
  assert.deepEqual(stateOf(s).model_changed, []);
  landed(s, 'src/modules/loyalty-points/models/point.ts');
  gen('npx medusa db:generate LOYALTY_MODULE');
  assert.deepEqual(stateOf(s).model_changed, []);
  landed(s, 'src/modules/blog/models/post.ts');
  gen('echo db:generate blog'); // not a runner
  assert.deepEqual(stateOf(s).model_changed, ['blog']);
});
function loadModelChanged(s) { try { return stateOf(s).model_changed; } catch { return []; } }

test('nits: session_id fallback is per session, never a shared none.json', () => {
  const dirp = path.join(home, '.claude/aaxis-medusa-hook-state');
  const mk = (extra) => ({ cwd: backend, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'medusa-atlas search a' }, tool_response: {}, ...extra });
  hook('posttooluse_bash', mk({ transcript_path: '/t/one.jsonl' }));
  hook('posttooluse_bash', mk({ transcript_path: '/t/two.jsonl' }));
  const files = fs.readdirSync(dirp);
  assert.ok(!files.includes('none.json'));
  assert.ok(files.filter((f) => f.startsWith('anon-')).length >= 2);
  const g = hook('pretooluse_edit', { cwd: backend, tool_name: 'Write', tool_input: { file_path: path.join(backend, 'src/workflows/q.ts'), content: 'x' }, transcript_path: '/t/three.jsonl' });
  assert.equal(verdict(g), 'deny'); // not unlocked by the other sessions' queries
});

test('nits: nudge needs a Medusa-specific term', () => {
  for (const t of ['what is the next step', 'please link me the docs', 'next step: customize the custom admin step', 'add a field to the custom link and the hook step']) assert.equal(prompt(sid(), t).out, null, t);
  assert.equal(verdict(prompt(sid(), 'add a medusa module with a data model and a link')), 'context');
  assert.equal(verdict(prompt(sid(), 'write a workflow with a step for each order')), 'context');
});

// ---------- search hint (PreToolUse Grep|Bash) ----------
test('search hint: facts, never a decision; once per session per hint type; Bash grep/rg/ag at command start or after ; &&', () => {
  const grep = (s, pattern, extra = {}, cwd = backend) => ({ session_id: s, cwd, hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern, ...extra } });
  const s = sid();
  const first = hook('pretooluse_search_hint', grep(s, 'createProductsWorkflow'));
  assert.equal(verdict(first), 'context');
  assert.equal(first.code, 0);
  assert.match(hso(first).additionalContext, /^\[search\] Symbol questions .* LSP tool .* `medusa-atlas search <term>`/);
  assert.ok(!/\b(?:use|should|must|never)\b/i.test(hso(first).additionalContext), 'facts, not imperatives');
  assert.equal(verdict(hook('pretooluse_search_hint', grep(s, 'anotherSymbol'))), 'none', 'symbol hint is once per session');
  const ext = hook('pretooluse_search_hint', grep(s, 'product.created'));
  assert.equal(verdict(ext), 'context');
  assert.match(hso(ext).additionalContext, /hook, event, route, workflow/);
  assert.equal(verdict(hook('pretooluse_search_hint', grep(s, '/admin/products'))), 'none', 'extension hint is once per session');
  const s2 = sid();
  for (const command of ['grep -rn FooService src', 'cd apps/backend && rg "FooService" src/modules', 'ls; ag FooService', '  grep -r -e FooService .']) {
    assert.equal(verdict(hook('pretooluse_search_hint', bash(`${s2}-${command.length}`, command))), 'context', command);
  }
});

test('search hint: silent for plain text, non-code scopes, pipes, non-search commands, and outside a Medusa project', () => {
  const s = sid();
  const grep = (pattern, extra = {}, cwd = backend) => ({ session_id: s, cwd, hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern, ...extra } });
  for (const p of [grep('TODO fix this'), grep('Foo', { glob: '*.md' }), grep('Foo', { type: 'json' }), grep('ab')]) assert.equal(verdict(hook('pretooluse_search_hint', p)), 'none', JSON.stringify(p.tool_input));
  for (const command of ['ls | grep Foo', 'echo grep Foo', 'git status', 'grep -rn "two words" src', 'grep Foo config.yaml']) assert.equal(verdict(hook('pretooluse_search_hint', bash(s, command))), 'none', command);
  assert.equal(verdict(hook('pretooluse_search_hint', grep('FooService', {}, tmp))), 'none', 'not a Medusa project');
  assert.equal(hook('pretooluse_search_hint', 'not json').code, 0);
  assert.equal(hook('pretooluse_search_hint', { session_id: s, cwd: backend, tool_name: 'Read', tool_input: {} }).raw, '');
});
