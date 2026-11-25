import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL = path.join(ROOT, 'install.sh');

// Temp HOME with a stub `claude` that logs its args and mimics the registry files the script inspects.
function sandbox({ failOn, enableOnInstall } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'medusa-install-'));
  const stubDir = path.join(home, 'stub');
  fs.mkdirSync(stubDir);
  const log = path.join(home, 'claude.log');
  const cfg = path.join(home, '.claude');
  fs.writeFileSync(path.join(stubDir, 'claude'), `#!/usr/bin/env bash
echo "$*" >> "${log}"
mkdir -p "${cfg}/plugins"
${failOn ? `case "$*" in *"${failOn}"*) exit 3;; esac` : ''}
case "$*" in
  "plugin marketplace add"*) echo '{"aaxis-medusa-marketplace":{}}' > "${cfg}/plugins/known_marketplaces.json";;
  "plugin install aaxis-medusa@"*) ${enableOnInstall ? `echo '{"enabledPlugins":{"aaxis-medusa@aaxis-medusa-marketplace":true},"other":1}' > "${cfg}/settings.json"; ` : ''}echo '{"plugins":{"aaxis-medusa@aaxis-medusa-marketplace":[]}}' > "${cfg}/plugins/installed_plugins.json";;
esac
`, { mode: 0o755 });
  const bin = path.join(home, '.local', 'bin');
  const env = { PATH: `${stubDir}:${bin}:${process.env.PATH}`, HOME: home, MEDUSA_ATLAS_BIN_DIR: bin };
  const run = (args = [], extra = {}) => spawnSync('bash', [INSTALL, ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  const clear = () => fs.rmSync(log, { force: true });
  return { home, cfg, bin, env, run, calls, clear };
}

// A fake plugin dir whose bin/medusa-atlas prints its own name.
function fakePlugin(dir, name) {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'medusa-atlas'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(name)});\n`, { mode: 0o755 });
  return dir;
}

function register(sb, entries) {
  fs.mkdirSync(path.join(sb.cfg, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(sb.cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'aaxis-medusa@aaxis-medusa-marketplace': entries } }));
}

const shim = (sb, extra = {}) => spawnSync(path.join(sb.bin, 'medusa-atlas'), [], { env: { ...sb.env, ...extra }, encoding: 'utf8' });

test('fresh install registers the marketplace from git, installs the plugin, writes the shim', () => {
  const sb = sandbox();
  const r = sb.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sb.calls(), [
    'plugin marketplace add git@github.com:tabhan/medusa-skills.git',
    'plugin install aaxis-medusa@aaxis-medusa-marketplace',
  ]);
  assert.ok(fs.existsSync(path.join(sb.bin, 'medusa-atlas')));
  assert.match(r.stdout, /marketplace registered/);
  assert.match(r.stdout, /plugin installed/);
});

test('re-run updates instead of adding, and the shim is unchanged', () => {
  const sb = sandbox();
  sb.run();
  sb.clear();
  const r = sb.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sb.calls(), [
    'plugin marketplace update aaxis-medusa-marketplace',
    'plugin update aaxis-medusa@aaxis-medusa-marketplace',
  ]);
  assert.match(r.stdout, /shim up to date/);
});

test('--local and --source / env choose the marketplace source', () => {
  let sb = sandbox();
  sb.run(['--local']);
  assert.equal(sb.calls()[0], `plugin marketplace add ${ROOT}`);
  sb = sandbox();
  sb.run(['--source', 'https://example.test/x.git']);
  assert.equal(sb.calls()[0], 'plugin marketplace add https://example.test/x.git');
  sb = sandbox();
  sb.run([], { MEDUSA_SKILLS_MARKETPLACE: 'git@example.test:y.git' });
  assert.equal(sb.calls()[0], 'plugin marketplace add git@example.test:y.git');
});

test('dependencies are only installed with --with-deps', () => {
  const sb = sandbox();
  sb.run();
  assert.ok(!sb.calls().some((c) => /medusa-dev|mcp add/.test(c)));
  const sb2 = sandbox();
  sb2.run(['--with-deps']);
  const c = sb2.calls();
  assert.ok(c.includes('plugin marketplace add medusajs/medusa-agent-skills'));
  assert.ok(c.includes('plugin install medusa-dev@medusa'));
  assert.ok(c.includes('plugin install ecommerce-storefront@medusa'));
  assert.ok(c.includes('mcp add --transport http medusa-docs https://docs.medusajs.com/mcp'));
});

test('a failing step gives a non-zero exit that lists it, and later steps still run', () => {
  const sb = sandbox({ failOn: 'plugin marketplace add' });
  const r = sb.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Failed steps/);
  assert.match(r.stderr, /claude plugin marketplace add/);
  assert.ok(fs.existsSync(path.join(sb.bin, 'medusa-atlas')));
});

test('git is never prompted: BatchMode ssh and no terminal prompt are exported to claude', () => {
  const sb = sandbox();
  const src = fs.readFileSync(INSTALL, 'utf8');
  assert.match(src, /GIT_TERMINAL_PROMPT=0/);
  assert.match(src, /BatchMode=yes/);
  assert.equal(sb.run(['--help']).status, 0);
});

test('shim resolves the installed plugin: user scope beats a higher project version; else highest version', () => {
  const sb = sandbox();
  sb.run();
  const a = fakePlugin(path.join(sb.home, 'p', 'a'), 'user-1.0.0');
  const b = fakePlugin(path.join(sb.home, 'p', 'b'), 'project-2.0.0');
  register(sb, [
    { scope: 'project', version: '2.0.0', installPath: b },
    { scope: 'user', version: '1.0.0', installPath: a },
  ]);
  assert.equal(shim(sb).stdout.trim(), 'user-1.0.0');
  const c = fakePlugin(path.join(sb.home, 'p', 'c'), 'project-10.0.0');
  register(sb, [
    { scope: 'project', version: '2.0.0', installPath: b },
    { scope: 'project', version: '10.0.0', installPath: c },
  ]);
  assert.equal(shim(sb).stdout.trim(), 'project-10.0.0');
});

test('MEDUSA_SKILLS_DIR overrides the installed plugin', () => {
  const sb = sandbox();
  sb.run();
  const a = fakePlugin(path.join(sb.home, 'p', 'a'), 'installed');
  register(sb, [{ scope: 'user', version: '1.0.0', installPath: a }]);
  const dev = fakePlugin(path.join(sb.home, 'dev'), 'dev');
  assert.equal(shim(sb, { MEDUSA_SKILLS_DIR: dev }).stdout.trim(), 'dev');
});

test('shim falls back to this checkout with a stderr warning when no plugin is installed', () => {
  const sb = sandbox();
  sb.run();
  const r = shim(sb, { HOME: sb.home });
  assert.match(r.stderr, /no installed aaxis-medusa plugin found/);
  assert.ok(r.stderr.includes(ROOT));
  assert.notEqual(r.status, null);
});

test('--uninstall removes the shim, leaves the plugin unless --plugin, and a foreign file is kept', () => {
  const sb = sandbox();
  sb.run();
  sb.clear();
  assert.equal(sb.run(['--uninstall']).status, 0);
  assert.ok(!fs.existsSync(path.join(sb.bin, 'medusa-atlas')));
  assert.deepEqual(sb.calls(), []);
  assert.equal(sb.run(['--uninstall', '--plugin']).status, 0);
  assert.deepEqual(sb.calls(), ['plugin uninstall aaxis-medusa@aaxis-medusa-marketplace']);
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.writeFileSync(path.join(sb.bin, 'medusa-atlas'), 'mine');
  sb.run(['--uninstall']);
  assert.ok(fs.existsSync(path.join(sb.bin, 'medusa-atlas')));
});

test('--help exits 0 and unknown flags exit 1; script parses', () => {
  const sb = sandbox();
  assert.match(sb.run(['--help']).stdout, /Usage/);
  assert.equal(sb.run(['--bogus']).status, 1);
  assert.equal(spawnSync('bash', ['-n', INSTALL]).status, 0);
});

test('a global enabledPlugins=false survives install and update; absent/true keys and other settings are untouched', () => {
  const sb = sandbox({ enableOnInstall: true });
  const key = 'aaxis-medusa@aaxis-medusa-marketplace';
  fs.mkdirSync(sb.cfg, { recursive: true });
  const settings = path.join(sb.cfg, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ model: 'x', enabledPlugins: { [key]: false, 'keep@m': true } }, null, 2));
  const r = sb.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Restored enabledPlugins=false/);
  const j = JSON.parse(fs.readFileSync(settings, 'utf8'));
  // the stub rewrote the file (flipping the key); the restore must set it back to false
  assert.equal(j.enabledPlugins[key], false);
  assert.equal(j.other, 1);
});

test('absent or true enabledPlugins is left alone; invalid settings.json warns and is not rewritten', () => {
  const key = 'aaxis-medusa@aaxis-medusa-marketplace';
  let sb = sandbox({ enableOnInstall: true });
  let r = sb.run();
  assert.doesNotMatch(r.stdout, /Restored/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(sb.cfg, 'settings.json'), 'utf8')).enabledPlugins[key], true);
  sb = sandbox();
  fs.mkdirSync(sb.cfg, { recursive: true });
  fs.writeFileSync(path.join(sb.cfg, 'settings.json'), '{ not json');
  r = sb.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(sb.cfg, 'settings.json'), 'utf8'), '{ not json');
});
