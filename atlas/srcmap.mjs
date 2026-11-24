// Source-map resolution (WP-A3). Zero dependencies: own Base64-VLQ decoder of `mappings`.
// Contract: resolveSrc(absDistFile, line, col?, opts?) -> {src, src_on_disk, gh, loc} | null
//   line is 1-based; col (optional) is 1-based (JS stack-trace convention).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const B64 = new Int8Array(128).fill(-1);
'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.split('').forEach((c, i) => { B64[c.charCodeAt(0)] = i; });

/** Decode a run of Base64-VLQ values (one segment) into an int array. */
export function decodeVLQ(str) {
  const out = [];
  let shift = 0, value = 0;
  for (let i = 0; i < str.length; i++) {
    const d = B64[str.charCodeAt(i)];
    if (d === undefined || d < 0) throw new Error(`invalid base64 VLQ char '${str[i]}'`);
    value += (d & 31) * 2 ** shift; // avoid 32-bit overflow on long values
    if (d & 32) { shift += 5; continue; }
    out.push(value % 2 ? -(value - 1) / 2 : value / 2);
    shift = 0; value = 0;
  }
  if (shift !== 0) throw new Error('truncated VLQ value');
  return out;
}

/**
 * Decode a v3 `mappings` string. Returns per-generated-line arrays (0-based line index)
 * of [genCol, srcLine, srcIdx, srcCol] (all 0-based); only segments that carry a source.
 */
export function decodeMappings(mappings) {
  const lines = [];
  let srcIdx = 0, srcLine = 0, srcCol = 0, nameIdx = 0; // carried across lines
  for (const lineStr of mappings.split(';')) {
    const segs = [];
    let genCol = 0; // resets per line
    if (lineStr) {
      for (const segStr of lineStr.split(',')) {
        if (!segStr) continue;
        const f = decodeVLQ(segStr);
        genCol += f[0];
        if (f.length >= 4) {
          srcIdx += f[1]; srcLine += f[2]; srcCol += f[3];
          if (f.length >= 5) nameIdx += f[4];
          segs.push([genCol, srcLine, srcIdx, srcCol]);
        }
      }
    }
    lines.push(segs);
  }
  return lines;
}

/** Decoded, queryable map. lines[i] = [[genCol, srcLine, srcIdx], ...] (0-based). */
export class SrcMap {
  constructor({ sources, lines }) {
    this.sources = sources;
    this.lines = lines;
    this._rev = null;
  }

  /** Forward lookup. line: 1-based, col: 0-based or undefined. -> {srcLine(1-based), srcIdx} | null */
  lookup(line, col) {
    const i = line - 1;
    if (!(i >= 0 && i < this.lines.length)) return null;
    const segs = this.lines[i];
    if (col !== undefined && col !== null && segs.length) {
      let best = segs[0];
      for (const s of segs) { if (s[0] <= col) best = s; else break; }
      return { srcLine: best[1] + 1, srcIdx: best[2] };
    }
    for (let k = 0; k <= 3 && i - k >= 0; k++) {
      const s = this.lines[i - k];
      if (s.length) return { srcLine: s[0][1] + 1, srcIdx: s[0][2] };
    }
    return null;
  }

  /** Reverse lookup: source line (1-based) of source `srcIdx` -> min generated line (1-based), else nearest following. */
  reverse(srcLine, srcIdx = 0) {
    if (!this._rev) {
      this._rev = new Map(); // srcIdx -> {map: srcLine0 -> minGenLine1, keys: sorted srcLine0[]}
      this.lines.forEach((segs, gi) => {
        for (const s of segs) {
          let e = this._rev.get(s[2]);
          if (!e) this._rev.set(s[2], e = { map: new Map(), keys: null });
          if (!e.map.has(s[1])) e.map.set(s[1], gi + 1); // gi ascending => first is min
        }
      });
      for (const e of this._rev.values()) e.keys = [...e.map.keys()].sort((a, b) => a - b);
    }
    const e = this._rev.get(srcIdx);
    if (!e) return null;
    const want = srcLine - 1;
    if (e.map.has(want)) return e.map.get(want);
    const k = e.keys.find((x) => x > want);
    return k === undefined ? null : e.map.get(k);
  }
}

// ---------------------------------------------------------------- cache

const mem = new Map(); // abs map path -> {mtimeMs,size,map}

function defaultCacheDir(mapFile) {
  // <workspace-root>/.medusa-ai/atlas/cache/srcmap, workspace root = parent of the node_modules holding the map
  const m = mapFile.split(path.sep);
  const nm = m.lastIndexOf('node_modules');
  if (nm <= 0) return null;
  return path.join(m.slice(0, nm).join(path.sep) || path.sep, '.medusa-ai', 'atlas', 'cache', 'srcmap');
}

function atomicWrite(file, data) {
  const tmp = `${file}.tmp.${process.pid}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

/** Load (decode or read from cache) a map file. Returns SrcMap | null. opts.cacheDir: string | false. */
export function loadMap(mapFile, opts = {}) {
  let st;
  try { st = fs.statSync(mapFile); } catch { return null; }
  const hit = mem.get(mapFile);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.cacheDir === opts.cacheDir) return hit.map;
  const cacheDir = opts.cacheDir === false ? null : (opts.cacheDir || defaultCacheDir(mapFile));
  const cfile = cacheDir && path.join(cacheDir, crypto.createHash('sha1').update(mapFile).digest('hex') + '.json');
  let map = null;
  if (cfile) {
    try {
      const c = JSON.parse(fs.readFileSync(cfile, 'utf8'));
      if (c.mtimeMs === st.mtimeMs && c.size === st.size && Array.isArray(c.lines)) {
        map = new SrcMap({ sources: c.sources, lines: c.lines });
        map.fromCache = true;
      }
    } catch { /* miss */ }
  }
  if (!map) {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(mapFile, 'utf8')); } catch { return null; }
    if (!raw || typeof raw.mappings !== 'string') return null;
    let decoded;
    try { decoded = decodeMappings(raw.mappings); } catch { return null; }
    const root = raw.sourceRoot || '';
    const sources = (raw.sources || []).map((s) => root ? path.posix.join(root, s) : s);
    // compact: lines of [genCol, srcLine, srcIdx]
    const lines = decoded.map((segs) => segs.map((s) => [s[0], s[1], s[2]]));
    map = new SrcMap({ sources, lines });
    if (cfile) {
      try {
        atomicWrite(cfile, JSON.stringify({ mtimeMs: st.mtimeMs, size: st.size, sources, lines }));
      } catch { /* cache is best effort */ }
    }
  }
  mem.set(mapFile, { mtimeMs: st.mtimeMs, size: st.size, cacheDir: opts.cacheDir, map });
  return map;
}

export function clearMemCache() { mem.clear(); }

// ---------------------------------------------------------------- package info + permalink

const pkgCache = new Map();

/** Nearest package.json at or above `file`. -> {dir, name, version, directory} | null */
export function packageOf(file) {
  let dir = path.dirname(file);
  for (;;) {
    if (pkgCache.has(dir)) return pkgCache.get(dir);
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj)) {
      let info = null;
      try {
        const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
        if (j.name) {
          const repo = typeof j.repository === 'object' ? j.repository : { url: j.repository };
          info = { dir, name: j.name, version: j.version, directory: repo && repo.directory, url: repo && repo.url };
        }
      } catch { /* ignore */ }
      if (info) { pkgCache.set(dir, info); return info; }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * Packages whose published package.json `repository.directory` does not match the real path in the
 * medusajs/medusa monorepo (verified at tag v2.23.0: core-flows publishes `packages/core-flows`, which 404s).
 * Keyed by package name; applied before trusting repository.directory. Editing this file also changes the
 * extractor hash (see index.mjs extractorHash), so affected shards go stale and rebuild with corrected links.
 */
export const REPO_DIR_OVERRIDES = {
  '@medusajs/core-flows': 'packages/core/core-flows',
};

/** GitHub permalink for a package-relative src path, or null. Only medusajs/medusa packages. */
export function githubLink(pkg, srcRel, line) {
  if (!pkg || !pkg.version || !srcRel || srcRel.startsWith('..')) return null;
  let directory = (pkg.name && REPO_DIR_OVERRIDES[pkg.name]) || pkg.directory;
  if (!directory) {
    if (!/^@medusajs\//.test(pkg.name || '')) return null;
    directory = `packages/modules/${pkg.name.split('/')[1]}`; // heuristic, see smoke test
  }
  const p = `${directory}/${srcRel}`.replace(/\\/g, '/');
  return `https://github.com/medusajs/medusa/blob/v${pkg.version}/${p}${line ? `#L${line}` : ''}`;
}

// ---------------------------------------------------------------- public API

function relPosix(from, to) { return path.relative(from, to).split(path.sep).join('/'); }

/**
 * Forward resolution. -> {src:"src/x.ts:214", src_on_disk, gh, loc:"dist/x.js:196", src_file, src_line, pkg} | null
 */
export function resolveSrc(absDistFile, line, col, opts = {}) {
  try {
    if (!absDistFile || !(line >= 1)) return null;
    const mapFile = absDistFile + '.map';
    const map = loadMap(mapFile, opts);
    if (!map) return null;
    const hit = map.lookup(line, col ? col - 1 : undefined);
    if (!hit) return null;
    const source = map.sources[hit.srcIdx];
    if (!source) return null;
    const pkg = packageOf(absDistFile);
    const root = pkg ? pkg.dir : path.dirname(absDistFile);
    const srcAbs = path.resolve(path.dirname(absDistFile), source);
    const srcRel = relPosix(root, srcAbs);
    return {
      src: `${srcRel}:${hit.srcLine}`,
      src_on_disk: fs.existsSync(srcAbs),
      gh: githubLink(pkg, srcRel, hit.srcLine),
      loc: `${relPosix(root, absDistFile)}:${line}`,
      src_file: srcRel, src_line: hit.srcLine,
      pkg: pkg ? pkg.name : null,
    };
  } catch { return null; }
}

function* walkMaps(dir) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') yield* walkMaps(p); }
    else if (e.name.endsWith('.js.map')) yield p;
  }
}

/**
 * Reverse resolution: package dir + package-relative src path ("src/x.ts") + line -> dist location.
 * -> {loc:"dist/x.js:196", dist_file(abs), dist_line, src:"src/x.ts:214", gh} | null
 */
export function resolveDist(pkgDir, srcRel, line, opts = {}) {
  try {
    srcRel = srcRel.replace(/\\/g, '/');
    const pkg = packageOf(path.join(pkgDir, 'package.json'));
    const srcAbs = path.join(pkgDir, srcRel);
    const tryMap = (mapFile) => {
      const map = loadMap(mapFile, opts);
      if (!map) return null;
      const dist = mapFile.slice(0, -4);
      const idx = map.sources.findIndex((s) => path.resolve(path.dirname(dist), s) === srcAbs);
      if (idx < 0) return null;
      const gl = map.reverse(line, idx);
      return gl ? { dist, gl } : null;
    };
    // tsc convention first: src/a/b.ts -> dist/a/b.js.map
    let found = null;
    const guess = path.join(pkgDir, 'dist', srcRel.replace(/^src\//, '').replace(/\.tsx?$/, '.js.map'));
    found = tryMap(guess);
    if (!found) for (const m of walkMaps(path.join(pkgDir, 'dist'))) { found = tryMap(m); if (found) break; }
    if (!found) return null;
    return {
      loc: `${relPosix(pkgDir, found.dist)}:${found.gl}`,
      dist_file: found.dist, dist_line: found.gl,
      src: `${srcRel}:${line}`,
      gh: githubLink(pkg, srcRel, line),
    };
  } catch { return null; }
}
