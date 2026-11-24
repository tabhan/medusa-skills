// `medusa-atlas version [diff|applies]`. run(args, io, startDir) -> exit code. Policy and grammar: docs/VERSIONING.md.
// Exit codes: 0 ok / everything applies | 1 some guidance out of range (applies) | 2 usage | 3 no project | 4 version unknown.
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, findProject } from './common.mjs';
import { parseArgs } from './cli.mjs';
import * as V from './versioning.mjs';
import * as notes from './notes.mjs';
import { parseVersion, RangeError_ } from './semver.mjs';

export const UNKNOWN_LINE = 'Medusa version unknown; only version-neutral guidance is active, version-specific guidance is inactive (advisory)';
export const UNKNOWN_EXIT = 4;
const USAGE = 'medusa-atlas version [--json]\n' +
  'medusa-atlas version diff [--from V] [--to V] [--since session|index] [--root DIR] [--json]\n' +
  'medusa-atlas version applies [--json] [-v] [<path-or-topic>...] | --list-active DIR | --list-inactive DIR\n';

function parse(args) {
  const { flags, pos } = parseArgs(args.map((a) => (a === '-v' ? '--verbose' : a)));
  return { flags, pos };
}

function noProject(io, start) {
  io.stderr.write(`medusa-atlas: not a Medusa project (no medusa-config.* found from ${start})\n`);
  return EXIT.ENV;
}

export async function run(args, io, start) {
  const sub = args[0] === 'diff' || args[0] === 'applies' ? args[0] : null;
  const { flags, pos } = parse(sub ? args.slice(1) : args);
  const origin = flags.project ? path.resolve(io.cwd, flags.project) : start;
  const project = findProject(origin);
  try {
    if (sub === 'diff') return diffCmd(project, flags, io, origin);
    if (sub === 'applies') return appliesCmd(project, flags, pos, io, origin);
    if (pos.length) { io.stderr.write(USAGE); return 2; }
    return versionCmd(project, flags, io, origin);
  } catch (e) {
    if (e instanceof RangeError_) { io.stderr.write(`medusa-atlas version: bad medusa range: ${e.message}\n`); return 2; }
    throw e;
  }
}

function versionCmd(project, flags, io, origin) {
  if (!project) return noProject(io, origin);
  const det = V.detect(project);
  if (flags.json) io.stdout.write(JSON.stringify({ version: det.version, source_pkg: det.source_pkg, index_version: V.indexVersion(project.root), last_session_version: V.readMarker(project.root), warnings: det.warnings, reason: det.reason }, null, 2) + '\n');
  else if (det.version) io.stdout.write(det.version + '\n');
  else io.stderr.write(`medusa-atlas version: unknown (${det.reason})\n`);
  for (const w of det.warnings) io.stderr.write(`medusa-atlas version: warning: ${w}\n`);
  return det.version ? EXIT.OK : UNKNOWN_EXIT;
}

function diffCmd(project, flags, io, origin) {
  const need = !(flags.from && flags.to);
  if (need && !project) return noProject(io, origin);
  const since = flags.since || 'session';
  if (!['session', 'index'].includes(since)) { io.stderr.write('medusa-atlas version diff: --since is session or index\n'); return 2; }
  let from = flags.from, to = flags.to, basis = 'given';
  if (!to) { const det = V.detect(project); if (!det.version) { io.stderr.write(`medusa-atlas version diff: installed version unknown (${det.reason})\n`); return UNKNOWN_EXIT; } to = det.version; }
  if (!from) {
    const idx = V.indexVersion(project.root), prev = V.readMarker(project.root);
    [from, basis] = since === 'index' ? [idx, 'atlas index'] : prev ? [prev, 'last session'] : [idx, 'atlas index'];
    if (!from) { io.stderr.write('medusa-atlas version diff: no earlier version recorded (atlas not built, no previous session); use --from\n'); return UNKNOWN_EXIT; }
  }
  const a = parseVersion(from), b = parseVersion(to);
  if (!a || !b) { io.stderr.write(`medusa-atlas version diff: unparsable version ${!a ? from : to}\n`); return 2; }
  const root = path.resolve(io.cwd, flags.root || V.GUIDANCE_ROOT);
  const rows = V.diff(root, a.join('.'), b.join('.'));
  if (flags.json) io.stdout.write(JSON.stringify({ from: a.join('.'), to: b.join('.'), basis, changes: rows }, null, 2) + '\n');
  else io.stdout.write(`medusa ${a.join('.')} -> ${b.join('.')} (from ${basis})\n${V.formatTable(rows)}\n`);
  return EXIT.OK;
}

const AREAS = [['skills/solutions/refs', 'solutions refs'], ['templates/skill-extensions', 'skill-extension rules (templates)'], ['skills', 'skills'], ['templates', 'templates'], ['agents', 'agents'], ['commands', 'commands']];
const areaOf = (rel) => (AREAS.find(([p]) => rel === p || rel.startsWith(p + '/')) || [null, 'other'])[1];

function collect(project, version, warnings, root) {
  const groups = new Map();
  const add = (g, entry) => { if (!groups.has(g)) groups.set(g, []); groups.get(g).push(entry); };
  const dirs = [[root, null]];
  const projExt = path.join(project.root, '.claude', 'skill-extensions');
  if (fs.existsSync(projExt)) dirs.push([projExt, 'project skill-extensions (.claude/skill-extensions)']);
  for (const [dir, fixed] of dirs) {
    const byFile = new Map();
    for (const x of V.resolve(dir, version, { warnings })) { if (!byFile.has(x.unit.path)) byFile.set(x.unit.path, []); byFile.get(x.unit.path).push(x); }
    for (const [file, xs] of byFile) {
      const rel = path.relative(dir, file).split(path.sep).join('/');
      const [fileU, ...parts] = xs;
      const scoped = parts.filter((p) => p.unit.range);
      if (!fileU.unit.range && !scoped.length && !fixed && !/^(skills\/solutions\/refs|templates\/skill-extensions)\//.test(rel)) continue; // elsewhere only files that carry a range
      add(fixed || areaOf(rel), { ref: rel, status: fileU.status, range: fileU.unit.effective, topic: fileU.unit.topic, parts: scoped.map((p) => ({ kind: p.unit.kind, lines: [p.unit.start, p.unit.end], range: p.unit.effective, status: p.status })) });
    }
  }
  const { notes: all, skipped } = notes.readNotes(project.root);
  for (const [slug, why] of skipped) warnings.push(`note ${slug} skipped: ${why}`);
  for (const n of all) add('notes (.medusa-ai/notes)', { ref: n.id, status: notes.isActive(n, version) ? V.ACTIVE : V.INACTIVE, range: n.medusa || '(none: always)', topic: null, parts: [] });
  return groups;
}

function appliesCmd(project, flags, pos, io, origin) {
  const listActive = flags['list-active'], listInactive = flags['list-inactive'];
  const modes = [pos.length > 0, !!listActive, !!listInactive].filter(Boolean).length;
  if (modes > 1) { io.stderr.write('medusa-atlas version applies: give at most one of <path-or-topic>..., --list-active, --list-inactive\n'); return 2; }
  if (!project) return noProject(io, origin);
  const det = V.detect(project);
  const version = det.version;
  const unknown = !version;
  if (unknown) io.stderr.write(`medusa-atlas version applies: ${UNKNOWN_LINE} (${det.reason})\n`);
  const warnings = [];
  const root = V.GUIDANCE_ROOT;
  const flush = () => { for (const w of warnings) io.stderr.write(`medusa-atlas version applies: warning: ${w}\n`); };
  if (listActive || listInactive) {
    const target = path.resolve(io.cwd, listActive || listInactive);
    if (!fs.existsSync(target)) { io.stderr.write(`medusa-atlas version applies: no such path ${target}\n`); return 2; }
    if (listActive) {
      const files = V.activeFiles(target, version, warnings);
      if (flags.json) io.stdout.write(JSON.stringify({ version, files }) + '\n');
      else for (const [p, skips] of Object.entries(files)) io.stdout.write(p + (skips.length ? `  [skip lines: ${skips.map((s) => s.join('-')).join(', ')}]` : '') + '\n');
    } else {
      const rows = V.resolve(target, version, { warnings }).filter((x) => x.status === V.INACTIVE);
      if (flags.json) io.stdout.write(JSON.stringify(rows.map((x) => x.unit.toJSON(x.status))) + '\n');
      else for (const x of rows) io.stdout.write(`${x.unit.ref()}  medusa ${x.unit.effective}\n`);
    }
    flush();
    return unknown ? UNKNOWN_EXIT : EXIT.OK;
  }
  let collected;
  if (pos.length) {
    collected = [];
    for (const t of pos) {
      const abs = path.resolve(io.cwd, t);
      if (fs.existsSync(abs)) collected.push(...V.resolve(abs, version, { warnings }));
      else {
        const found = V.findTopic(t, root, version);
        if (!found.length) { io.stderr.write(`medusa-atlas version applies: '${t}' is neither an existing path nor a known topic\n`); return 2; }
        collected.push(...found);
      }
    }
    flush();
    const out = collected.filter((x) => x.status === V.INACTIVE);
    if (flags.json) io.stdout.write(JSON.stringify(collected.map((x) => x.unit.toJSON(x.status))) + '\n');
    else for (const x of collected) if (flags.verbose || x.status !== V.ACTIVE) io.stdout.write(`${x.status.padEnd(8)} ${x.unit.ref()}  medusa ${x.unit.effective}\n`);
    return unknown ? UNKNOWN_EXIT : out.length ? 1 : EXIT.OK;
  }
  const groups = collect(project, version, warnings, root);
  flush();
  let inactive = 0;
  if (flags.json) {
    io.stdout.write(JSON.stringify({ version, groups: Object.fromEntries(groups) }) + '\n');
    for (const es of groups.values()) inactive += es.filter((e) => e.status === V.INACTIVE).length;
  } else {
    io.stdout.write(`Medusa ${version || 'unknown'}\n`);
    for (const [g, es] of groups) {
      io.stdout.write(`${g}:\n`);
      for (const e of es) {
        if (e.status === V.INACTIVE) inactive++;
        io.stdout.write(`  ${e.status.padEnd(8)} ${e.ref}  medusa ${e.range}\n`);
        for (const p of e.parts) io.stdout.write(`           ${p.status.padEnd(8)} ${p.kind} lines ${p.lines[0]}-${p.lines[1]}  medusa ${p.range}\n`);
      }
    }
  }
  return unknown ? UNKNOWN_EXIT : inactive ? 1 : EXIT.OK;
}
