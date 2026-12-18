import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isCurrent, PACKAGES } from '../../hooks/sessionstart_lsp_install.mjs';

test('isCurrent: false when empty, true only with binary and matching stamp', () => {
  const d = mkdtempSync(join(tmpdir(), 'lspi-'));
  assert.equal(isCurrent(d), false);
  mkdirSync(join(d, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(d, 'node_modules', '.bin', 'typescript-language-server'), '');
  assert.equal(isCurrent(d), false);
  writeFileSync(join(d, 'lsp-install.stamp'), 'old');
  assert.equal(isCurrent(d), false);
  writeFileSync(join(d, 'lsp-install.stamp'), PACKAGES.join(' '));
  assert.equal(isCurrent(d), true);
});
