// architect-gate bookkeeping: SMALL-change exemption and per-section re-gating of a replanned plan.
// Pure functions + a tiny git reader; the CLI (`medusa-atlas gate ...`) is a thin wrapper. Never needs the atlas index.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha1 } from './common.mjs';

export const SMALL_FILES = 3;
const MEDUSA_AI = /^\.medusa-ai\//;
// Risk paths: a change touching one is never SMALL (posix paths relative to the repo root; backend prefix allowed).
export const RISK_PATH = new RegExp([
  '(^|/)medusa-config\\.[cm]?[jt]s$',
  '(^|/)src/modules/[^/]+/models/',
  '(^|/)migrations/',
  '(^|/)src/workflows/',
  '(^|/)src/api/(?:.*/)?middlewares[^/]*$',
  '(^|/)src/links/',
  '(^|/)(?:package\\.json|package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock)$',
  '(^|/)\\.env[^/]*$',
].join('|'));
// Risk constructs in added lines: overriding a module service (extending an existing service class, not the MedusaService factory)
// or patching @medusajs.
export const RISK_CONTENT = /^\+(?!\+\+).*(?:node_modules\/@medusajs|patch-package|@medusajs\/[\w./-]+["'`].*\bpatch|\bextends\s+(?!MedusaService\b)[\w.]*Service\b|\boverride\w*Service\b|\b\w+Service\.prototype\.)/m;
// Medusa internals: an import/require/re-export of a build or source path of @medusajs/medusa. Public entry points
// (`@medusajs/medusa`, `@medusajs/medusa/core-flows`, `@medusajs/framework/...`, `@medusajs/js-sdk`) are not matched.
export const RISK_IMPORT = /^\+(?!\+\+).*(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]@medusajs\/medusa\/(?:dist|src|build|lib)(?:\/|["'`])/m;
export const BASES = ['origin/develop', 'develop', 'origin/main', 'main', 'origin/master', 'master'];

/** {small, reason}: at most SMALL_FILES files outside `.medusa-ai/`, none on a risk path, no risk construct in `addedText`. */
export function isSmallChange(paths, addedText = '') {
  const files = [...new Set(paths.map((p) => String(p).split(path.sep).join('/')).filter((p) => p && !MEDUSA_AI.test(p)))];
  if (files.length > SMALL_FILES) return { small: false, reason: `${files.length} files (max ${SMALL_FILES})` };
  const risky = files.find((p) => RISK_PATH.test(p));
  if (risky) return { small: false, reason: `risk path ${risky}` };
  if (RISK_CONTENT.test(addedText)) return { small: false, reason: 'adds a module service override or @medusajs patch' };
  if (RISK_IMPORT.test(addedText)) return { small: false, reason: 'not SMALL: imports Medusa internals' };
  return { small: true, reason: `${files.length} file(s), no risk path` };
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout : null;
}

/** Changed files (branch vs its base, working tree, untracked) and their added lines. Empty when not a git repo. */
export function gitChange(cwd) {
  const top = (git(cwd, 'rev-parse', '--show-toplevel') || '').trim();
  if (!top) return { paths: [], added: '' };
  const base = BASES.find((b) => git(top, 'rev-parse', '--verify', '-q', b) !== null);
  const names = new Set();
  const lines = [];
  const add = (out) => { for (const l of (out || '').split('\n')) if (l) names.add(l); };
  if (base) { add(git(top, 'diff', '--name-only', `${base}...HEAD`)); lines.push(git(top, 'diff', '-U0', `${base}...HEAD`) || ''); }
  add(git(top, 'diff', '--name-only', 'HEAD'));
  const untracked = (git(top, 'ls-files', '--others', '--exclude-standard') || '').split('\n').filter(Boolean);
  add(untracked.join('\n'));
  for (const f of untracked) { // new files: every line counts as added
    let text = '';
    try { text = fs.readFileSync(path.join(top, f), 'utf8'); } catch { /* unreadable or a directory */ }
    lines.push(text.split('\n').map((l) => `+${l}`).join('\n'));
  }
  lines.push(git(top, 'diff', '-U0', 'HEAD') || '');
  return { paths: [...names], added: lines.join('\n') };
}

// ---- approved plan sections ----
export const APPROVED = /^Approved-Section:[ \t]*(.+?)[ \t]*=[ \t]*([0-9a-f]{12})[ \t]*$/gm;
const HEADING = /^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm;

/** {heading: 12-hex hash of the whitespace-normalised section body} (text before the first heading is skipped). */
export function planSections(text = '') {
  const marks = [...text.matchAll(HEADING)];
  const out = {};
  marks.forEach((m, i) => {
    const body = text.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : text.length);
    out[m[1].trim()] = sha1(body.split(/\s+/).filter(Boolean).join(' ')).slice(0, 12);
  });
  return out;
}

export const verdictOf = (text = '') => {
  const m = /^\s*Verdict:\s*(approved|rejected)\b/im.exec(text.split('\n').find((l) => l.trim()) || '');
  return m ? m[1].toLowerCase() : null;
};

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
export const defaultGateFile = (planFile) => path.join(path.dirname(planFile), 'architect-gate.md');

/** {recorded, changed, new, removed, unchanged}: plan sections vs the ones recorded by the last approved verdict. Nothing recorded: gate the whole plan. */
export function gateDiff(planFile, gateFile = defaultGateFile(planFile)) {
  const before = Object.fromEntries([...read(gateFile).matchAll(APPROVED)].map((m) => [m[1], m[2]]));
  const now = planSections(read(planFile));
  return {
    recorded: Object.keys(before).length > 0,
    changed: Object.keys(now).filter((h) => h in before && before[h] !== now[h]),
    new: Object.keys(now).filter((h) => !(h in before)),
    removed: Object.keys(before).filter((h) => !(h in now)),
    unchanged: Object.keys(now).filter((h) => before[h] === now[h]),
  };
}

/** Replace the `Approved-Section:` lines of an approved verdict file with the plan's current sections. False when not approved. */
export function gateRecord(planFile, gateFile = defaultGateFile(planFile)) {
  const text = read(gateFile);
  if (verdictOf(text) !== 'approved') return false;
  const body = text.replace(APPROVED, '').replace(/\n+$/, '\n');
  const lines = Object.entries(planSections(read(planFile))).map(([h, d]) => `Approved-Section: ${h} = ${d}\n`).join('');
  fs.writeFileSync(gateFile, `${body}\n${lines}`);
  return true;
}

/** 'small' | 'approved' | 'rejected' | 'missing': what a gate check accepts is small or approved. */
export function gateState(planFile, gateFile, change) {
  if (isSmallChange(change.paths, change.added).small) return 'small';
  return verdictOf(read(gateFile)) || 'missing';
}
