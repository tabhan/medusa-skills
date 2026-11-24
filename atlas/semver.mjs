// Minimal semver range support for note `medusa:` ranges (no dependencies).
// Grammar: sets joined by `||`; a set is comparators joined by spaces or commas; a comparator is
// `[op]version` with op in >= <= > < = ^ ~ and a version that may be partial or use x/*; also `a - b`.

const XR = /^[xX*]$/;

export class RangeError_ extends Error {}

/** [major, minor, patch] of the leading numeric part of a version string, or null. */
export function parseVersion(text) {
  const m = /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(text ?? ''));
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
}

const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Partial version with wildcards -> {parts:[n|null x3]} or throws. */
function partial(text) {
  const bits = String(text).trim().replace(/^v/, '').split('.');
  if (bits.length < 1 || bits.length > 3 || bits.some((b) => b === '')) throw new RangeError_(`bad version '${text}'`);
  const parts = [null, null, null];
  for (let i = 0; i < bits.length; i++) {
    const b = bits[i].replace(/[-+].*$/, '');
    if (XR.test(b)) break;
    if (!/^\d+$/.test(b)) throw new RangeError_(`bad version '${text}'`);
    parts[i] = Number(b);
  }
  return parts;
}

const lo = (p) => [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
function upper(p) {
  if (p[0] == null) return null;
  if (p[1] == null) return [p[0] + 1, 0, 0];
  if (p[2] == null) return [p[0], p[1] + 1, 0];
  return null;
}

function comparators(token) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token);
  if (!m) throw new RangeError_(`bad comparator '${token}'`);
  const op = m[1] || '';
  const p = partial(m[2]);
  const out = [];
  if (p[0] == null) return op === '<' ? [['<', [0, 0, 0]]] : []; // any (or nothing below 0)
  if (op === '^') {
    out.push(['>=', lo(p)]);
    const [M, n, pa] = [p[0], p[1] ?? 0, p[2] ?? 0];
    if (M > 0) out.push(['<', [M + 1, 0, 0]]);
    else if (p[1] == null) out.push(['<', [1, 0, 0]]);
    else if (n > 0 || p[2] == null) out.push(['<', [0, n + 1, 0]]);
    else out.push(['<', [0, 0, pa + 1]]);
  } else if (op === '~') {
    out.push(['>=', lo(p)], ['<', p[1] == null ? [p[0] + 1, 0, 0] : [p[0], p[1] + 1, 0]]);
  } else if (op === '' || op === '=') {
    out.push(['>=', lo(p)]);
    const u = upper(p);
    if (u) out.push(['<', u]);
    else out[0][0] = '=';
  } else if (op === '>=') out.push(['>=', lo(p)]);
  else if (op === '<') out.push(['<', lo(p)]);
  else if (op === '>') {
    const u = upper(p);
    out.push(u ? ['>=', u] : ['>', lo(p)]);
  } else if (op === '<=') {
    const u = upper(p);
    out.push(u ? ['<', u] : ['<=', lo(p)]);
  }
  return out;
}

/** Parse a range into [[comparator...] ...] (OR of ANDs); throws RangeError_ when invalid. */
export function parseRange(text) {
  const src = String(text ?? '').trim();
  if (!src) throw new RangeError_('empty range');
  return src.split('||').map((set) => {
    let s = set.trim().replace(/,/g, ' ').replace(/\s+/g, ' ');
    if (!s) return [];
    s = s.replace(/(^|\s)([\dxX*][\w.*-]*) - ([\dxX*][\w.*-]*)/, (_, pre, a, b) => `${pre}>=${a} <=${b}`);
    s = s.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
    return s.split(' ').flatMap(comparators);
  });
}

export function satisfies(version, range) {
  const v = Array.isArray(version) ? version : parseVersion(version);
  if (!v) return false;
  return parseRange(range).some((set) => set.every(([op, c]) => {
    const d = cmp(v, c);
    return op === '>=' ? d >= 0 : op === '>' ? d > 0 : op === '<' ? d < 0 : op === '<=' ? d <= 0 : d === 0;
  }));
}
