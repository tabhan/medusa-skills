// `medusa-atlas srcloc` subcommand (WP-A3). Dispatched from atlas/cli.mjs:
//   import { run } from './cli-srcloc.mjs';  exitCode = await run(argvAfterSubcommand, { cwd, stdout, stderr, stdin })
// Exit codes: 0 ok | 3 environment/usage (file or package not found) | 5 no map / no mapping.
import fs from 'node:fs';
import path from 'node:path';
import { resolveSrc, resolveDist } from './srcmap.mjs';

const USAGE = `usage:
  medusa-atlas srcloc <dist-file>:<line>[:<col>] [--json] [--project DIR]
  medusa-atlas srcloc --reverse <pkg>/<src/x.ts>:<line> [--json] [--project DIR]
  medusa-atlas srcloc --stdin [--project DIR]
`;

function parseArgs(argv) {
  const o = { json: false, reverse: false, stdin: false, project: null, pos: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--reverse') o.reverse = true;
    else if (a === '--stdin') o.stdin = true;
    else if (a === '--project') o.project = argv[++i];
    else if (a.startsWith('--project=')) o.project = a.slice(10);
    else if (a === '-h' || a === '--help') o.help = true;
    else o.pos.push(a);
  }
  return o;
}

function* searchRoots(start) {
  let dir = path.resolve(start);
  for (;;) {
    yield dir;
    const apps = ['apps', 'packages'];
    for (const g of apps) {
      let ents = [];
      try { ents = fs.readdirSync(path.join(dir, g)); } catch { /* none */ }
      for (const e of ents) yield path.join(dir, g, e);
    }
    const up = path.dirname(dir);
    if (up === dir) return;
    dir = up;
  }
}

/** Locate <root>/node_modules/@medusajs/<name> (name may include scope) from cwd/--project. */
export function findPackageDir(spec, start) {
  const name = spec.startsWith('@') ? spec : `@medusajs/${spec}`;
  for (const r of searchRoots(start)) {
    const d = path.join(r, 'node_modules', name);
    if (fs.existsSync(path.join(d, 'package.json'))) return d;
  }
  return null;
}

/** Resolve a user-supplied dist path (absolute, relative, or @medusajs/<pkg>/dist/...) to an absolute file. */
export function resolveDistPath(p, cwd) {
  p = p.replace(/^file:\/\//, '');
  if (path.isAbsolute(p)) return p;
  const rel = path.resolve(cwd, p);
  if (fs.existsSync(rel)) return rel;
  const m = p.match(/^(@[^/]+\/[^/]+|[^@/][^/]*)\/(.+)$/);
  if (m) {
    const dir = findPackageDir(m[1], cwd);
    if (dir) return path.join(dir, m[2]);
  }
  return rel;
}

function fmtForward(r) {
  return `${r.loc} -> ${r.src}${r.src_on_disk ? '' : ' (not on disk)'}${r.gh ? ' ' + r.gh : ''}`;
}

/** Rewrite every `…/dist/…js:L[:C]` frame in text, appending ` [src/x.ts:L <gh>]`. */
export function rewriteStackTrace(text, cwd, opts = {}) {
  const re = /((?:file:\/\/)?[^\s()'"<>]*?\/dist\/[^\s()'"<>]*?\.js):(\d+)(?::(\d+))?/g;
  return text.replace(re, (all, file, l, c) => {
    const abs = resolveDistPath(file, cwd);
    const r = resolveSrc(abs, Number(l), c ? Number(c) : undefined, opts);
    if (!r) return all;
    return `${all} [${r.src}${r.gh ? ' ' + r.gh : ''}]`;
  });
}

async function readAll(stream) {
  let s = '';
  for await (const chunk of stream) s += chunk;
  return s;
}

export async function run(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const o = parseArgs(argv);
  const cwd = path.resolve(o.project || io.cwd || process.cwd());
  const out = (s) => stdout.write(s + '\n');
  const err = (s) => stderr.write(s + '\n');
  const opts = io.cacheDir !== undefined ? { cacheDir: io.cacheDir } : {};

  if (o.help) { stdout.write(USAGE); return 0; }

  if (o.stdin) {
    const text = await readAll(io.stdin || process.stdin);
    stdout.write(rewriteStackTrace(text, cwd, opts));
    return 0;
  }

  const target = o.pos[0];
  if (!target) { stderr.write(USAGE); return 3; }
  const m = target.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (!m) { err(`srcloc: expected <file>:<line>[:<col>], got '${target}'`); return 3; }
  const line = Number(m[2]);
  const col = m[3] ? Number(m[3]) : undefined;

  if (o.reverse) {
    const rm = m[1].match(/^(@[^/]+\/[^/]+|[^@/][^/]*)\/(src\/.+)$/);
    if (!rm) { err(`srcloc --reverse: expected <pkg>/<src/x.ts>:<line>, got '${target}'`); return 3; }
    const pkgDir = findPackageDir(rm[1], cwd);
    if (!pkgDir) { err(`srcloc: package '${rm[1]}' not found from ${cwd}`); return 3; }
    const r = resolveDist(pkgDir, rm[2], line, opts);
    if (!r) { err(`srcloc: no dist mapping for ${rm[2]}:${line} in ${rm[1]}`); return 5; }
    if (o.json) out(JSON.stringify({ src: r.src, loc: r.loc, gh: r.gh, dist_file: r.dist_file }));
    else out(`${r.src} -> ${r.loc}${r.gh ? ' ' + r.gh : ''}`);
    return 0;
  }

  const abs = resolveDistPath(m[1], cwd);
  if (!fs.existsSync(abs)) { err(`srcloc: file not found: ${abs}`); return 3; }
  const r = resolveSrc(abs, line, col, opts);
  if (!r) { err(`srcloc: no source map or no mapping for ${abs}:${line}`); return 5; }
  if (o.json) out(JSON.stringify({ loc: r.loc, src: r.src, src_on_disk: r.src_on_disk, gh: r.gh }));
  else out(fmtForward(r));
  return 0;
}

export default run;
