#!/usr/bin/env bash
# Convenience installer for the aaxis-medusa Claude Code plugin.
#   ./install.sh                  register the marketplace (or update it), install (or update) the plugin, write the CLI shim
#   ./install.sh --local          register this checkout instead of the git remote
#   ./install.sh --with-deps      also install the optional dependencies listed in the README
#   ./install.sh --uninstall      remove the medusa-atlas shim (add --plugin to also uninstall the plugin)
# Env: MEDUSA_SKILLS_MARKETPLACE (git source, default git@github.com:tabhan/medusa-skills.git),
#      MEDUSA_ATLAS_BIN_DIR (shim dir, default ~/.local/bin), CLAUDE_CONFIG_DIR (default ~/.claude).

if [ -z "${BASH_VERSION:-}" ] || [ "${BASH_SOURCE[0]}" != "$0" ]; then
  echo "Run ./install.sh directly; do not source it." >&2
  return 1 2>/dev/null || exit 1
fi
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MP_NAME="aaxis-medusa-marketplace"
PLUGIN="aaxis-medusa@$MP_NAME"
SOURCE="${MEDUSA_SKILLS_MARKETPLACE:-git@github.com:tabhan/medusa-skills.git}"
BIN_DIR="${MEDUSA_ATLAS_BIN_DIR:-$HOME/.local/bin}"
CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
WITH_DEPS=0
UNINSTALL=0
UNINSTALL_PLUGIN=0
FAILED=()
CHANGES=()

usage() {
  cat <<'USAGE'
Usage: ./install.sh [options]
  --source URL      marketplace git source (env MEDUSA_SKILLS_MARKETPLACE; default git@github.com:tabhan/medusa-skills.git)
  --local           register this checkout as the marketplace source
  --with-deps       also install the optional dependencies (medusa-agent-skills plugins, medusa-docs MCP, ai-sdlc-c1)
  --uninstall       remove the medusa-atlas shim
  --plugin          with --uninstall: also uninstall the plugin
  -h, --help        show this help
Re-run any time: it updates what is already installed.
USAGE
}

while [ $# -gt 0 ]; do
  arg="$1"; shift
  case "$arg" in
    --source) SOURCE="${1:?--source needs a value}"; shift ;;
    --local) SOURCE="$SCRIPT_DIR" ;;
    --with-deps) WITH_DEPS=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --plugin) UNINSTALL_PLUGIN=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; usage >&2; exit 1 ;;
  esac
done

export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes}"

run() { # run a claude step; record a failure instead of aborting
  if "$@"; then return 0; fi
  FAILED+=("$*"); return 1
}

has_key() { # file, JSON key
  [ -f "$1" ] && grep -q "\"$2\"" "$1" 2>/dev/null
}
marketplace_known() { has_key "$CONFIG_DIR/plugins/known_marketplaces.json" "${1:-$MP_NAME}"; }
plugin_installed() { has_key "$CONFIG_DIR/plugins/installed_plugins.json" "${1:-$PLUGIN}"; }

SHIM="$BIN_DIR/medusa-atlas"
SETTINGS="$CONFIG_DIR/settings.json"

# `claude plugin install` at user scope writes enabledPlugins[key]=true, overriding a deliberate global false
# (users disable plugins globally and enable them per project). Snapshot the explicit falses, restore them after.
# $1 = snapshot|restore, rest = plugin keys; snapshot prints a JSON list, restore reads it from FALSE_KEYS.
enabled_plugins() {
  local mode="$1"; shift
  node -e '
    const fs = require("fs");
    const [file, mode, ...keys] = process.argv.slice(1);
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { process.exit(0); }
    let j;
    try { j = JSON.parse(text); } catch { process.stderr.write("warning: " + file + " is not valid JSON; leaving enabledPlugins alone\n"); process.exit(0); }
    const ep = (j && typeof j === "object" && j.enabledPlugins) || {};
    if (mode === "snapshot") { console.log(JSON.stringify(keys.filter((k) => ep[k] === false))); process.exit(0); }
    const want = JSON.parse(process.env.FALSE_KEYS || "[]");
    const fixed = want.filter((k) => ep[k] !== false);
    if (!fixed.length) process.exit(0);
    j.enabledPlugins = ep;
    for (const k of fixed) ep[k] = false;
    const indent = /^\{\n(\s+)"/.exec(text);
    fs.writeFileSync(file, JSON.stringify(j, null, indent ? indent[1] : 2) + "\n");
    console.log(fixed.join(" "));
  ' "$SETTINGS" "$mode" "$@"
}

if [ "$UNINSTALL" -eq 1 ]; then
  if grep -q 'medusa-atlas shim' "$SHIM" 2>/dev/null; then
    rm -f "$SHIM"; echo "removed $SHIM"
  else
    echo "no medusa-atlas shim at $SHIM"
  fi
  if [ "$UNINSTALL_PLUGIN" -eq 1 ]; then
    if command -v claude >/dev/null 2>&1; then
      run claude plugin uninstall "$PLUGIN" || true
    else
      FAILED+=("claude plugin uninstall $PLUGIN (claude CLI not found)")
    fi
  fi
  if [ "${#FAILED[@]}" -gt 0 ]; then
    echo "Failed steps:" >&2; printf '  %s\n' "${FAILED[@]}" >&2; exit 1
  fi
  exit 0
fi

if command -v claude >/dev/null 2>&1; then
  ENABLE_KEYS=("$PLUGIN")
  [ "$WITH_DEPS" -eq 1 ] && ENABLE_KEYS+=(medusa-dev@medusa ecommerce-storefront@medusa)
  FALSE_KEYS="$(enabled_plugins snapshot "${ENABLE_KEYS[@]}")"
  export FALSE_KEYS
  if marketplace_known; then
    echo "Updating marketplace $MP_NAME"
    run claude plugin marketplace update "$MP_NAME" && CHANGES+=("marketplace updated")
  else
    echo "Registering marketplace $MP_NAME ($SOURCE)"
    run claude plugin marketplace add "$SOURCE" && CHANGES+=("marketplace registered from $SOURCE")
  fi
  if plugin_installed; then
    echo "Updating $PLUGIN"
    run claude plugin update "$PLUGIN" && CHANGES+=("plugin updated")
  else
    echo "Installing $PLUGIN"
    run claude plugin install "$PLUGIN" && CHANGES+=("plugin installed")
  fi
  if [ "$WITH_DEPS" -eq 1 ]; then
    echo "Installing optional dependencies"
    if ! marketplace_known medusa; then
      run claude plugin marketplace add medusajs/medusa-agent-skills && CHANGES+=("marketplace medusajs/medusa-agent-skills registered")
    fi
    for p in medusa-dev@medusa ecommerce-storefront@medusa; do
      plugin_installed "$p" || { run claude plugin install "$p" && CHANGES+=("plugin $p installed"); }
    done
    run claude mcp add --transport http medusa-docs https://docs.medusajs.com/mcp && CHANGES+=("MCP medusa-docs added")
    echo "  (ai-sdlc-c1 is only needed for the SDLC adapter: install it from your AAXIS marketplace)" >&2
  fi
  restored="$(enabled_plugins restore)"
  if [ -n "$restored" ]; then
    echo "Restored enabledPlugins=false (your global setting) for: $restored"
    CHANGES+=("kept globally disabled: $restored")
  fi
else
  FAILED+=("claude CLI not found on PATH: run 'claude plugin marketplace add $SOURCE' and 'claude plugin install $PLUGIN'")
fi

# The CLI: a shim that runs the installed plugin's copy, so it matches the version the hooks run.
if [ -f "$SCRIPT_DIR/bin/medusa-atlas" ]; then
  mkdir -p "$BIN_DIR"
  new="$(mktemp "$BIN_DIR/.medusa-atlas.XXXXXX")"
  {
    cat <<'HEAD'
#!/usr/bin/env node
// medusa-atlas shim (written by install.sh): runs bin/medusa-atlas of the installed aaxis-medusa plugin.
// MEDUSA_SKILLS_DIR (plugin developers) overrides; the checkout is only the no-plugin fallback.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
HEAD
    printf 'const FALLBACK = %s;\n' "$(printf '%s' "$SCRIPT_DIR" | node -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(0,"utf8")))')"
    cat <<'BODY'
const ver = (v) => (String(v).match(/\d+/g) || ['0']).map(Number);
const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; };
function pluginDir() {
  const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  let plugins;
  try { plugins = JSON.parse(fs.readFileSync(path.join(cfg, 'plugins', 'installed_plugins.json'), 'utf8')).plugins || {}; } catch { return null; }
  const found = [];
  for (const [key, entries] of Object.entries(plugins)) {
    if (key.split('@')[0] !== 'aaxis-medusa' || !Array.isArray(entries)) continue;
    for (const e of entries) {
      const p = e && e.installPath;
      if (p && fs.existsSync(path.join(p, 'bin', 'medusa-atlas'))) found.push({ user: e.scope === 'user', v: ver(e.version), p });
    }
  }
  found.sort((a, b) => (a.user === b.user ? cmp(a.v, b.v) : a.user ? 1 : -1));
  return found.length ? found[found.length - 1].p : null;
}
let root = process.env.MEDUSA_SKILLS_DIR || pluginDir();
if (!root) {
  root = FALLBACK;
  process.stderr.write(`medusa-atlas: no installed aaxis-medusa plugin found, using the checkout at ${root}\n`);
}
const r = spawnSync(process.execPath, [path.join(root, 'bin', 'medusa-atlas'), ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
BODY
  } > "$new"
  chmod +x "$new"
  if [ -f "$SHIM" ] && cmp -s "$new" "$SHIM"; then
    rm -f "$new"; echo "shim up to date: $SHIM"
  else
    mv -f "$new" "$SHIM"; CHANGES+=("shim written: $SHIM"); echo "shim written: $SHIM (-> installed plugin; MEDUSA_SKILLS_DIR overrides; fallback $SCRIPT_DIR)"
  fi
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) echo "  (add $BIN_DIR to PATH to use medusa-atlas)" >&2 ;;
  esac
fi

echo "Summary:"
if [ "${#CHANGES[@]}" -gt 0 ]; then printf '  %s\n' "${CHANGES[@]}"; else echo "  nothing changed"; fi
if [ "${#FAILED[@]}" -gt 0 ]; then
  echo "Failed steps (re-run by hand):" >&2; printf '  %s\n' "${FAILED[@]}" >&2; exit 1
fi
echo "Done. Start a new Claude Code session to pick up the plugin."
