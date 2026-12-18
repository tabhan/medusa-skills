#!/usr/bin/env node
// SessionStart: installs the TypeScript language server into ${CLAUDE_PLUGIN_DATA} (survives plugin updates) so the
// plugin's LSP needs no global install. Detached and silent: never blocks the session, never writes to stdout.
// Skipped when the data dir is unknown, the install is current, or one is already running.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const PACKAGES = ['typescript-language-server@^4', 'typescript@^5'];
const STAMP = 'lsp-install.stamp';
const LOCK_TTL_MS = 10 * 60 * 1000;

/** True when the data dir already holds the current package set and the server binary. */
export function isCurrent(dataDir) {
  try {
    return existsSync(join(dataDir, 'node_modules', '.bin', 'typescript-language-server'))
      && readFileSync(join(dataDir, STAMP), 'utf8').trim() === PACKAGES.join(' ');
  } catch { return false; }
}

function main() {
  const dataDir = process.env.CLAUDE_PLUGIN_DATA;
  if (!dataDir || isCurrent(dataDir)) return;
  try {
    mkdirSync(dataDir, { recursive: true });
    const lock = join(dataDir, 'lsp-install.lock');
    try { if (Date.now() - statSync(lock).mtimeMs < LOCK_TTL_MS) return; } catch { /* no lock */ }
    writeFileSync(lock, String(process.pid));
    const cmd = `npm install --prefix "${dataDir}" --no-audit --no-fund --silent ${PACKAGES.map((p) => `"${p}"`).join(' ')}`
      + ` && printf '%s' "${PACKAGES.join(' ')}" > "${join(dataDir, STAMP)}"; rm -f "${lock}"`;
    spawn('sh', ['-c', cmd], { detached: true, stdio: 'ignore' }).unref();
  } catch { /* best effort */ }
}
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) main();
