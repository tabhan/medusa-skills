// Minimal shell tokenizer for the guard hooks. Accident-proofing, not a sandbox: it splits a command line into
// segments (&&, ||, ;, |, &, newline, subshell parens), unquotes words, extracts redirects and heredocs, and
// recurses into $(...), `...` and <(...). It never evaluates variables. See docs/design.md 6.0 (threat model).
import path from 'node:path';

export const SUBST = '\u0001'; // placeholder left in a word where $(...) / `...` was substituted

/** @typedef {{substSegs:object[], words:string[], redirs:{op:string,target:string}[], heredocs:string[], herestr:string[], pipeFrom:object|null, subst:boolean, nested:boolean}} Segment */
const newSeg = (nested) => ({ words: [], redirs: [], heredocs: [], herestr: [], pipeFrom: null, subst: false, substSegs: [], nested });

function matchParen(s, i) { // s[i] === '(' ; returns index of matching ')' or -1
  let depth = 0, q = '';
  for (let j = i; j < s.length; j++) {
    const ch = s[j];
    if (q) { if (ch === '\\' && q === '"') j++; else if (ch === q) q = ''; continue; }
    if (ch === '\\') { j++; continue; }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return j;
  }
  return -1;
}

/** @returns {Segment[]} top-level segments first, then segments found inside substitutions (nested: true). */
export function parseShell(input, depth = 0, nested = false) {
  const src = String(input).replace(/\$\{?IFS\}?/g, ' ');
  const out = [];
  const inner = [];
  let seg = newSeg(nested);
  let word = null;
  let pending = null;           // redirect operator awaiting its target word
  let nextPipe = null;
  const here = [];              // heredocs waiting for the next newline: {delim, strip, seg}
  const n = src.length;

  const endWord = () => {
    if (word === null) return;
    const w = word; word = null;
    if (pending) {
      const p = pending; pending = null;
      if (p.op === '<<' || p.op === '<<-') here.push({ delim: w, strip: p.op === '<<-', seg });
      else if (p.op === '<<<') seg.herestr.push(w);
      else if (p.op === '>&' && /^(?:\d+|-)$/.test(w)) { /* fd duplication */ }
      else seg.redirs.push({ op: p.op, target: w });
    } else seg.words.push(w);
  };
  const endSeg = (sep) => {
    endWord(); pending = null;
    const used = seg.words.length || seg.redirs.length || seg.heredocs.length;
    if (used) { if (nextPipe && !seg.pipeFrom) seg.pipeFrom = nextPipe; out.push(seg); }
    nextPipe = sep === '|' && used ? seg : null;
    seg = newSeg(nested);
  };
  const addInner = (text) => { const sub = parseShell(text, depth + 1, true); inner.push(...sub); seg.substSegs.push(...sub); };
  const subst = (open, close) => { // $( ... ) at src[open]
    const text = src.slice(open + 2, close);
    if (depth < 4) addInner(text);
    word = (word || '') + SUBST; seg.subst = true;
  };

  for (let i = 0; i < n; i++) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') { endWord(); continue; }
    if (ch === '\n') {
      endSeg(';');
      if (here.length) { // consume heredoc bodies
        for (const h of here.splice(0)) {
          const lines = [];
          let j = i + 1;
          while (j <= n) {
            let e = src.indexOf('\n', j); if (e < 0) e = n;
            const line = src.slice(j, e);
            j = e + 1;
            const cmp = h.strip ? line.replace(/^\t+/, '') : line;
            if (cmp === h.delim) break;
            lines.push(line);
            if (e >= n) break;
          }
          h.seg.heredocs.push(lines.join('\n'));
          i = Math.min(j - 1, n);
        }
      }
      continue;
    }
    if (ch === '#' && word === null) { while (i < n && src[i] !== '\n') i++; i--; continue; }
    if (ch === '\\') { if (src[i + 1] === '\n') { i++; continue; } word = (word || '') + (src[i + 1] ?? ''); i++; continue; }
    if (ch === "'") { const e = src.indexOf("'", i + 1); const end = e < 0 ? n : e; word = (word || '') + src.slice(i + 1, end); i = end; continue; }
    if (ch === '"') {
      word = word || '';
      let j = i + 1;
      for (; j < n && src[j] !== '"'; j++) {
        if (src[j] === '\\' && j + 1 < n) { const nx = src[j + 1]; word += ('$`"\\\n'.includes(nx)) ? (nx === '\n' ? '' : nx) : '\\' + nx; j++; continue; }
        if (src[j] === '$' && src[j + 1] === '(') { const c = matchParen(src, j + 1); if (c > 0) { subst(j, c); j = c; continue; } }
        if (src[j] === '`') { const e = src.indexOf('`', j + 1); if (e > 0) { if (depth < 4) addInner(src.slice(j + 1, e)); word += SUBST; seg.subst = true; j = e; continue; } }
        word += src[j];
      }
      i = j; continue;
    }
    if (ch === '$' && src[i + 1] === '(') { const c = matchParen(src, i + 1); if (c > 0) { subst(i, c); i = c; continue; } }
    if ((ch === '<' || ch === '>') && src[i + 1] === '(') { const c = matchParen(src, i + 1); if (c > 0) { subst(i, c); i = c; continue; } }
    if (ch === '`') { const e = src.indexOf('`', i + 1); if (e > 0) { if (depth < 4) addInner(src.slice(i + 1, e)); word = (word || '') + SUBST; seg.subst = true; i = e; continue; } }
    if (ch === '&' && src[i + 1] === '>') {
      endWord(); const op = src[i + 2] === '>' ? '&>>' : '&>'; pending = { op }; i += op.length - 1; continue;
    }
    if (ch === '>' || ch === '<') {
      let fdOnly = word !== null && /^\d+$/.test(word);
      if (fdOnly) word = null; else endWord();
      let op = ch;
      if (ch === '>') { if (src[i + 1] === '>') op = '>>'; else if (src[i + 1] === '|') op = '>|'; else if (src[i + 1] === '&') op = '>&'; }
      else if (src[i + 1] === '<') { op = src[i + 2] === '<' ? '<<<' : (src[i + 2] === '-' ? '<<-' : '<<'); }
      pending = { op }; i += op.length - 1; continue;
    }
    if (ch === '|') { endSeg(src[i + 1] === '|' ? '||' : '|'); if (src[i + 1] === '|' || src[i + 1] === '&') i++; continue; }
    if (ch === '&') { endSeg(src[i + 1] === '&' ? '&&' : '&'); if (src[i + 1] === '&') i++; continue; }
    if (ch === ';' || ch === '(' || ch === ')') { endSeg(';'); continue; }
    word = (word || '') + ch;
  }
  endSeg(';');
  return out.concat(inner);
}

// ---------- command word identification ----------
const SKIP = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '}', 'time', 'nohup', 'builtin', 'setsid', 'stdbuf']);
export const base = (w) => path.basename(String(w).replace(/\/+$/, ''));
const isAssign = (w) => /^[A-Za-z_]\w*\+?=/.test(w);

/** {name, args, env, idx}: command word after env assignments and sudo/env/command/exec wrappers. */
export function commandOf(words) {
  const env = [];
  let i = 0;
  for (; i < words.length; i++) {
    const w = words[i];
    if (isAssign(w)) { env.push(w); continue; }
    const b = base(w);
    if (SKIP.has(w) || SKIP.has(b) && b !== w) continue;
    if (b === 'sudo' || b === 'doas') {
      while (i + 1 < words.length && words[i + 1].startsWith('-')) { i++; if (/^-(?:u|g|h|p|C|D|R|T|r|t|U)$/.test(words[i])) i++; }
      continue;
    }
    if (b === 'env') {
      while (i + 1 < words.length && (words[i + 1].startsWith('-') || isAssign(words[i + 1]))) {
        i++; if (isAssign(words[i])) env.push(words[i]); else if (/^-(?:u|C|S)$/.test(words[i])) i++;
      }
      continue;
    }
    if (b === 'command' || b === 'exec') { while (i + 1 < words.length && words[i + 1].startsWith('-')) i++; continue; }
    if (b === 'nice' || b === 'ionice') { while (i + 1 < words.length && words[i + 1].startsWith('-')) { i++; if (/^-n$/.test(words[i])) i++; } continue; }
    if (b === 'timeout') { while (i + 1 < words.length && words[i + 1].startsWith('-')) i++; i++; continue; }
    break;
  }
  if (i >= words.length) return { name: '', args: [], env, idx: words.length };
  return { name: base(words[i]), args: words.slice(i + 1), env, idx: i };
}

export const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
/** Literal payloads of `sh -c "<payload>"` anywhere in the words (also behind docker exec / ssh). */
export function shellPayloads(words) {
  const res = [];
  for (let i = 0; i < words.length - 2; i++) if (SHELLS.has(base(words[i])) && /^-[a-z]*c$/.test(words[i + 1])) res.push(words[i + 2]);
  const { name, args } = commandOf(words);
  if (name === 'eval' && args.length) res.push(args.join(' '));
  return res;
}

/** Positional arguments (no flags); everything after `--` is positional. valueFlags: flags that consume the next word. */
export function positionals(args, valueFlags = []) {
  const res = [];
  let dd = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (dd) { res.push(a); continue; }
    if (a === '--') { dd = true; continue; }
    if (a.startsWith('-') && a.length > 1) { if (valueFlags.includes(a)) i++; continue; }
    res.push(a);
  }
  return res;
}

export const RUNNERS = new Set(['medusa', 'npx', 'yarn', 'pnpm', 'npm', 'bun', 'bunx', 'pnpx', 'node', 'corepack', 'turbo', 'nx', 'make', 'mise', 'just']);
export const WRAPPERS = new Set(['docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl', 'ssh', 'nsenter', 'chroot', 'su', 'runuser', 'devcontainer', 'lima', 'colima']);

/** If `words` is a runner (or a container/ssh wrapper around one) invoking one of `subs`, returns {sub, rest}. */
export function runnerSub(words, subs) {
  const { name } = commandOf(words);
  if (!RUNNERS.has(name) && !WRAPPERS.has(name)) return null;
  let sawRunner = RUNNERS.has(name);
  for (let j = commandOf(words).idx + 1; j < words.length; j++) {
    const w = words[j];
    if (subs.includes(w) && sawRunner) return { sub: w, rest: words.slice(j + 1) };
    if (RUNNERS.has(base(w))) sawRunner = true;
  }
  return null;
}
