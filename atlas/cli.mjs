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
import { build } from './build.mjs';
import { shardStatus, indexState } from './index.mjs';
import { search, searchShard, show, resolveShardName } from './search.mjs';
import * as reg from './extractors/index.mjs';

const HELP = `medusa-atlas build [--all] [--shard a,b] [--project DIR]
medusa-atlas status [--json]                      exit 0 ok | 1 stale | 2 missing
medusa-atlas search <term> [--shard s] [--limit N] [--json]
medusa-atlas <shard> <term> [--limit N] [--json]  ${Object.keys(reg.ALIASES).join('|')}
medusa-atlas show <shard> <id> [--json]
medusa-atlas srcloc <dist-file>:<line>[:<col>] | --reverse <pkg>/<src/x.ts>:<line> | --stdin
common: --project DIR (start directory for project discovery)
`;

const BOOL = new Set(['all', 'json', 'help', 'reverse', 'stdin']);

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
  const code = state === 'ok' ? EXIT.OK : state === 'stale' ? 1 : EXIT.MISSING;
  if (flags.json) {
    io.stdout.write(JSON.stringify({ state, built_at: man?.built_at ?? null, medusa_version: man?.medusa_version ?? null, outDir: project.outDir, shards: Object.fromEntries(Object.entries(st).map(([k, v]) => [k, { ...v, count: man?.shards?.[k]?.count ?? null }])) }) + '\n');
  } else {
    io.stdout.write(`index: ${state}  (${project.outDir})${man?.medusa_version ? `  medusa ${man.medusa_version}` : ''}\n`);
    for (const [k, v] of Object.entries(st)) io.stdout.write(`  ${k.padEnd(12)} ${v.state.padEnd(8)} ${String(man?.shards?.[k]?.count ?? '-').padStart(6)}  ${v.reasons.join(', ')}\n`);
    if (state !== 'ok') io.stdout.write('run: medusa-atlas build\n');
  }
  return code;
}

async function cmdBuild(project, flags, io) {
  const shards = flags.shard ? reg.parseShardList(flags.shard) : undefined;
  const res = await build(project, { all: !!flags.all, shards, out: { write: (s) => io.stdout.write(s) } });
  if (!res.targets.length) io.stdout.write('all shards fresh; nothing to rebuild\n');
  else io.stdout.write(`done in ${(res.ms / 1000).toFixed(1)}s -> ${project.outDir}\n`);
  const failed = Object.keys(res.errors);
  if (failed.length) { io.stderr.write(`build errors in: ${failed.join(', ')}\n`); return EXIT.BUILD_ERRORS; }
  return EXIT.OK;
}

function emitHits(res, flags, io, what) {
  if (res.state === 'stale' && res.stale.length) io.stderr.write(`! stale: ${res.stale.join(',')} — run medusa-atlas build\n`);
  if (!res.hits.length) { io.stderr.write(`no hits for '${what}'\n`); return EXIT.NO_HITS; }
  for (const h of res.hits) {
    if (flags.json) { const { _score, ...rec } = h; io.stdout.write(JSON.stringify(rec) + '\n'); } else io.stdout.write(formatHit(h) + '\n');
  }
  if (res.total > res.hits.length && !flags.json) io.stdout.write(`... ${res.total - res.hits.length} more (use --limit)\n`);
  return EXIT.OK;
}

export async function main(argv, ioIn) {
  const io = ioDefaults(ioIn);
  try {
    const { flags, pos } = parseArgs(argv);
    const cmd = pos[0];
    if (!cmd || flags.help || cmd === 'help') { io.stdout.write(HELP); return cmd || flags.help ? EXIT.OK : 2; }
    if (cmd === 'srcloc') return await cmdSrcloc(argv.slice(argv.indexOf('srcloc') + 1), io);

    const start = flags.project ? path.resolve(io.cwd, flags.project) : io.cwd;
    const project = requireProject(start);
    const limit = Math.max(1, parseInt(flags.limit ?? '20', 10) || 20);

    if (cmd === 'build') return await cmdBuild(project, flags, io);
    if (cmd === 'status') return cmdStatus(project, flags, io);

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
    return emitHits(search(project, { term, shard, limit }), flags, io, term);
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
