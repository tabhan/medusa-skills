// medusa-atlas CLI. `main(argv, io?) -> exit code` (bin/medusa-atlas sets process.exitCode).
//
// Exit codes: 0 ok/hits | 1 build errors or stale (status) | 2 index missing | 3 environment (no project / no TypeScript)
//             4 locked | 5 no hits / srcloc unresolved.
//
// CONTRACT for WP-A3: `medusa-atlas srcloc ...` dispatches to atlas/cli-srcloc.mjs, loaded lazily. That module must export
//   run(args: string[], io: {cwd, stdin, stdout, stderr}) -> number | Promise<number>
// (aliases `main` or a default export are also accepted). `args` are the argv after the word `srcloc`, flags untouched.
// io.stdout/io.stderr have .write(string); io.stdin is a Node Readable; io.cwd is the working dir (or --project override is NOT applied).
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { AtlasError, EXIT, PLUGIN_ROOT, findProject, requireProject, posix } from './common.mjs';
import { readManifest } from './store.mjs';
import { build, buildStaged, refreshNotes } from './build.mjs';
import * as gate from './gate.mjs';
import { shardStatus, indexState, indexHealth } from './index.mjs';
import { search, searchShard, show, resolveShardName } from './search.mjs';
import * as reg from './extractors/index.mjs';
import * as notes from './notes.mjs';
import * as memory from './memory.mjs';

const HELP = `medusa-atlas build [--all] [--shard a,b] [--background] [--project DIR]   --background: staged incremental rebuild, new generation flips in only on success
medusa-atlas status [--json]                      exit 0 ok | 1 stale | 2 missing
medusa-atlas search <term> [--shard s] [--limit N] [--json]
medusa-atlas <shard> <term> [--limit N] [--json]  ${Object.keys(reg.ALIASES).join('|')}
medusa-atlas show <shard> <id> [--json]
medusa-atlas notes [term] [--always|--anchored|--lint] [--all] [--limit N] [--json]   project notes (.medusa-ai/notes)
medusa-atlas memory inventory|apply [--plan FILE|-] [--json] [--no-build]   auto-memory -> notes
medusa-atlas version [diff|applies] [--json]       installed Medusa version; diff vs index/last session; which guidance applies (docs/VERSIONING.md)
medusa-atlas gate small|diff|record|check [--plan FILE] [--gate FILE] [--files a,b]   architect-gate: SMALL exemption, per-section re-gating (exit 0 ok, 1 not)
medusa-atlas srcloc <dist-file>:<line>[:<col>] | --reverse <pkg>/<src/x.ts>:<line> | --stdin
common: --project DIR (start directory for project discovery)
`;

const BOOL = new Set(['all', 'json', 'help', 'reverse', 'stdin', 'always', 'anchored', 'lint', 'no-build', 'verbose', 'background']);

export function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (BOOL.has(k)) flags[k] = true;
      else if (v !== undefined) flags[k] = v;
      else flags[k] = argv[++i];
    } else pos.push(a);
  }
  return { flags, pos };
}

/** One line per hit; vendor hits show the original source (+dist loc, gh) when srcmap data is present. */
export function formatHit(r) {
  const head = `[${r.shard}] ${r.id}  ${r.text ?? ''}`;
  let where;
  if (r.origin === 'vendor' || r.origin === 'core' || r.loc) {
    if (r.src) where = `${r.src} (${r.loc || `${r.file}:${r.line}`})${r.gh ? ` ${r.gh}` : ''}`;
    else if (r.file) where = `${r.file}${r.line ? `:${r.line}` : ''}`;
  } else if (r.file) where = `${r.file}${r.line ? `:${r.line}` : ''}`;
  return where ? `${head}  ${where}` : head;
}

function ioDefaults(io = {}) {
  return { cwd: io.cwd || process.cwd(), stdin: io.stdin || process.stdin, stdout: io.stdout || process.stdout, stderr: io.stderr || process.stderr };
}

async function cmdSrcloc(args, io) {
  const f = path.join(PLUGIN_ROOT, 'atlas', 'cli-srcloc.mjs');
  if (!fs.existsSync(f)) { io.stderr.write('medusa-atlas: srcloc is not available (atlas/cli-srcloc.mjs missing)\n'); return EXIT.ENV; }
  const mod = await import(pathToFileURL(f).href);
  const fn = mod.run || mod.main || mod.default;
  if (typeof fn !== 'function') { io.stderr.write('medusa-atlas: atlas/cli-srcloc.mjs exports no run()\n'); return EXIT.ENV; }
  return Number((await fn(args, io)) ?? 0);
}

function cmdStatus(project, flags, io) {
  const man = readManifest(project.outDir);
  const st = shardStatus(project);
  const state = indexState(project);
  const health = indexHealth(project);
  const code = state === 'ok' ? EXIT.OK : state === 'stale' ? 1 : EXIT.MISSING;
  if (flags.json) {
    io.stdout.write(JSON.stringify({ state, health: { state: health.state, cause: health.cause ?? null, reasons: health.reasons }, built_at: man?.built_at ?? null, medusa_version: man?.medusa_version ?? null, outDir: project.outDir, shards: Object.fromEntries(Object.entries(st).map(([k, v]) => [k, { ...v, count: man?.shards?.[k]?.count ?? null }])) }) + '\n');
  } else {
    io.stdout.write(`index: ${state}  (${project.outDir})${man?.medusa_version ? `  medusa ${man.medusa_version}` : ''}\n`);
    for (const [k, v] of Object.entries(st)) io.stdout.write(`  ${k.padEnd(12)} ${v.state.padEnd(8)} ${String(man?.shards?.[k]?.count ?? '-').padStart(6)}  ${v.reasons.join(', ')}\n`);
    if (health.state === 'unusable') io.stdout.write(`index unusable (${health.cause}: ${health.reasons.join(', ')}); edits to extension files are denied until: medusa-atlas build\n`);
    else if (state !== 'ok') io.stdout.write('run: medusa-atlas build  (hooks reindex in the background at Stop / SessionStart)\n');
  }
  return code;
}

/** gate small|diff|record|check: needs no atlas index. Exit 0 = ok/small/recorded, 1 = not. */
function cmdGate(action, flags, io) {
  const plan = flags.plan && path.resolve(io.cwd, flags.plan);
  const gateFile = flags.gate ? path.resolve(io.cwd, flags.gate) : plan && gate.defaultGateFile(plan);
  const change = () => {
    const g = gate.gitChange(flags.project ? path.resolve(io.cwd, flags.project) : io.cwd);
    return flags.files ? { paths: String(flags.files).split(',').map((f) => f.trim()).filter(Boolean), added: g.added } : g;
  };
  if (action === 'small') {
    const c = change();
    const r = gate.isSmallChange(c.paths, c.added);
    io.stdout.write(`${r.small ? 'SMALL' : 'not SMALL'}: ${r.reason}\n`);
    return r.small ? 0 : 1;
  }
  if (!plan || !['diff', 'record', 'check'].includes(action)) { io.stderr.write('usage: medusa-atlas gate small|diff|record|check [--plan FILE] [--gate FILE] [--files a,b]\n'); return 2; }
  if (action === 'record') {
    const ok = gate.gateRecord(plan, gateFile);
    io.stdout.write(ok ? 'recorded the approved plan sections\n' : `${path.basename(gateFile)} is not approved; nothing recorded\n`);
    return ok ? 0 : 1;
  }
  if (action === 'diff') {
    const d = gate.gateDiff(plan, gateFile);
    io.stdout.write(d.recorded ? `re-gate only changed/new sections\n${['changed', 'new', 'removed', 'unchanged'].map((k) => `${k}: ${d[k].join('; ') || '-'}`).join('\n')}\n` : 'no approved sections recorded: gate the whole plan\n');
    return 0;
  }
  const state = gate.gateState(plan, gateFile, change());
  io.stdout.write(`gate: ${state}${state === 'small' ? ' (exempt: no verdict needed)' : ''}\n`);
  return state === 'small' || state === 'approved' ? 0 : 1;
}

async function cmdBuild(project, flags, io) {
  const shards = flags.shard ? reg.parseShardList(flags.shard) : undefined;
  if (flags.background) {
    const r = await buildStaged(project, { shards, all: !!flags.all });
    io.stdout.write(`background rebuild: ${r}\n`);
    return r === 'failed' ? EXIT.BUILD_ERRORS : EXIT.OK;
  }
  const res = await build(project, { all: !!flags.all, shards, out: { write: (s) => io.stdout.write(s) } });
  if (!res.targets.length) io.stdout.write('all shards fresh; nothing to rebuild\n');
  else io.stdout.write(`done in ${(res.ms / 1000).toFixed(1)}s -> ${project.outDir}\n`);
  const failed = Object.keys(res.errors);
  if (failed.length) { io.stderr.write(`build errors in: ${failed.join(', ')}\n`); return EXIT.BUILD_ERRORS; }
  return EXIT.OK;
}

function emitHits(res, flags, io, what, project) {
  if (res.state === 'stale' && res.stale.length) io.stderr.write(`! stale: ${res.stale.join(',')} — run medusa-atlas build\n`);
  if (!res.hits.length) { io.stderr.write(`no hits for '${what}'\n`); return EXIT.NO_HITS; }
  const attached = notes.attachNotes(res.hits, notes.load(project.outDir), readManifest(project.outDir)?.medusa_version);
  for (const h of res.hits) {
    const found = attached.get(`${h.shard}\0${h.id}`) || [];
    if (flags.json) {
      const { _score, ...rec } = h;
      io.stdout.write(JSON.stringify(found.length ? { ...rec, notes: found.map((n) => ({ slug: n.id, title: n.title, file: n.file })) } : rec) + '\n');
    } else {
      io.stdout.write(formatHit(h) + '\n');
      for (const n of found) io.stdout.write(`    note: ${n.id} - ${n.title}\n`);
    }
  }
  if (res.total > res.hits.length && !flags.json) io.stdout.write(`... ${res.total - res.hits.length} more (use --limit)\n`);
  return EXIT.OK;
}

/** notes: 0 when something is listed, 1 when nothing matches. */
async function cmdNotes(project, term, flags, io) {
  if (flags.lint) {
    const bad = notes.lint(project.root);
    for (const [slug, reason] of bad) io.stdout.write(`${slug}: ${reason}\n`);
    io.stdout.write(bad.length ? `${bad.length} note(s) fail validation\n` : 'all notes valid\n');
    return bad.length ? 1 : 0;
  }
  if (await refreshNotes(project)) io.stderr.write('notes shard refreshed (a note file changed)\n');
  const stale = shardStatus(project, ['notes']).notes;
  if (stale.state !== 'fresh') io.stderr.write(`! notes shard ${stale.state}${stale.reasons.length ? ` (${stale.reasons.join(', ')})` : ''} — run medusa-atlas build --shard notes\n`);
  const all = notes.load(project.outDir);
  const version = readManifest(project.outDir)?.medusa_version;
  let found = term ? notes.searchNotes(all, term, version, !!flags.all) : notes.byRecency(flags.all ? all : notes.activeNotes(all, version));
  if (flags.always) found = found.filter((n) => n.surface === 'always');
  else if (flags.anchored) found = found.filter((n) => n.surface === 'anchored');
  const limit = parseInt(flags.limit ?? '', 10) || (flags.always || !term ? notes.ALWAYS_CAP : 5);
  if (flags.json) io.stdout.write(JSON.stringify({ query: term, total: found.length, notes: found.slice(0, limit) }) + '\n');
  else {
    for (const n of found.slice(0, limit)) io.stdout.write(notes.formatNote(n, version) + '\n');
    if (found.length > limit) io.stdout.write(`... ${found.length - limit} more (use --limit)\n`);
    if (flags.always && found.length > notes.ALWAYS_CAP) io.stdout.write(`warning: ${found.length} always notes exceed the cap of ${notes.ALWAYS_CAP}\n`);
    if (!found.length) io.stdout.write(`no notes${term ? ` for '${term}'` : ''}\n`);
  }
  return found.length ? EXIT.OK : 1;
}

async function readPlan(file, io) {
  if (file !== '-') return JSON.parse(fs.readFileSync(path.resolve(io.cwd, file), 'utf8'));
  const chunks = [];
  for await (const c of io.stdin) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8'));
}

async function cmdMemory(project, action, flags, io) {
  const mdir = memory.memoryDirs([project.root])[0];
  if (action === 'inventory') {
    const rows = memory.inventory(mdir);
    if (flags.json) io.stdout.write(JSON.stringify(rows) + '\n');
    else if (!rows.length) io.stdout.write('nothing to migrate\n');
    else io.stdout.write(memory.writeInventory(project.root, mdir, rows).join('\n') + '\n');
    return EXIT.OK;
  }
  if (action === 'apply') {
    if (!flags.plan) { io.stderr.write('usage: medusa-atlas memory apply --plan FILE|-\n'); return 2; }
    let plan;
    try { plan = await readPlan(flags.plan, io); } catch (e) { io.stderr.write(`medusa-atlas: cannot read plan: ${e.message}\n`); return 2; }
    const { lines, code } = memory.applyPlan(project.root, mdir, plan, { build: !flags['no-build'] });
    io.stdout.write(lines.join('\n') + '\n');
    return code;
  }
  io.stderr.write('usage: medusa-atlas memory inventory|apply [--plan FILE|-]\n');
  return 2;
}

export async function main(argv, ioIn) {
  const io = ioDefaults(ioIn);
  try {
    const { flags, pos } = parseArgs(argv);
    const cmd = pos[0];
    if (!cmd || flags.help || cmd === 'help') { io.stdout.write(HELP); return cmd || flags.help ? EXIT.OK : 2; }
    if (cmd === 'version') {
      const mod = await import('./cli-version.mjs');
      const rest = argv.slice(argv.indexOf('version') + 1);
      return Number(await mod.run(rest, io, flags.project ? path.resolve(io.cwd, flags.project) : io.cwd));
    }
    if (cmd === 'gate') return cmdGate(pos[1], flags, io);
    if (cmd === 'srcloc') return await cmdSrcloc(argv.slice(argv.indexOf('srcloc') + 1), io);

    const start = flags.project ? path.resolve(io.cwd, flags.project) : io.cwd;
    const project = requireProject(start);
    const limit = Math.max(1, parseInt(flags.limit ?? '20', 10) || 20);

    if (cmd === 'build') return await cmdBuild(project, flags, io);
    if (cmd === 'status') return cmdStatus(project, flags, io);
    if (cmd === 'notes') return await cmdNotes(project, pos.slice(1).join(' '), flags, io);
    if (cmd === 'memory') return await cmdMemory(project, pos[1], flags, io);

    if (cmd === 'show') {
      const [, shard, ...idp] = pos;
      if (!shard || !idp.length) { io.stderr.write('usage: medusa-atlas show <shard> <id>\n'); return 2; }
      const name = resolveShardName(shard);
      if (!name) { io.stderr.write(`unknown shard: ${shard}\n`); return 2; }
      if (indexState(project) === 'missing') { io.stderr.write('index missing; run: medusa-atlas build\n'); return EXIT.MISSING; }
      const rec = show(project, name, idp.join(' '));
      if (!rec) { io.stderr.write(`no record '${idp.join(' ')}' in ${name}\n`); return EXIT.NO_HITS; }
      const { shard: _s, ...plain } = rec;
      io.stdout.write(JSON.stringify(plain, null, flags.json ? 0 : 2) + '\n');
      return EXIT.OK;
    }

    let shard, term;
    if (cmd === 'search') { shard = flags.shard; term = pos.slice(1).join(' '); } else {
      shard = resolveShardName(cmd);
      if (!shard) { io.stderr.write(`unknown command: ${cmd}\n${HELP}`); return 2; }
      term = pos.slice(1).join(' ');
    }
    if (!term) { io.stderr.write('usage: medusa-atlas <shard|search> <term>\n'); return 2; }
    if (indexState(project) === 'missing') { io.stderr.write('index missing; run: medusa-atlas build\n'); return EXIT.MISSING; }
    if (shard && cmd !== 'search') {
      // a specific, unbuilt shard is "missing" (exit 2), not "no hits"
      const man = readManifest(project.outDir);
      if (!man?.shards?.[shard]) { io.stderr.write(`shard '${shard}' not built; run: medusa-atlas build --shard ${shard}\n`); return EXIT.MISSING; }
    }
    return emitHits(search(project, { term, shard, limit }), flags, io, term, project);
  } catch (e) {
    if (e instanceof AtlasError) {
      io.stderr.write(`medusa-atlas: ${e.message}\n`);
      return e.exit;
    }
    io.stderr.write(`medusa-atlas: ${e && e.stack || e}\n`);
    return 1;
  }
}

export { findProject, posix, searchShard };
