#!/usr/bin/env bash
# LSP wrapper for the plugin's `medusa-typescript` server (see .claude-plugin/plugin.json).
# Resolves typescript-language-server (project, then plugin data dir, then PATH) and a Node >= 22 (the current node, else
# the newest nvm install), keeps the typings cache under <project>/.medusa-ai/lsp/, and exec's the server on stdio.
# Silent unless nothing can be found: then one line goes to <project>/.medusa-ai/lsp/wrapper.log and it exits 1.
PROJ="${MEDUSA_PROJECT_DIR:-${CLAUDE_PROJECT_DIR:-$PWD}}"
case "$PROJ" in *'${'*) PROJ="$PWD" ;; esac # the host left the variable unexpanded
LSP_DIR="$PROJ/.medusa-ai/lsp"
MIN_NODE=22

fail() {
  mkdir -p "$LSP_DIR" 2>/dev/null && printf '%s aaxis-medusa lsp-ts: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$LSP_DIR/wrapper.log" 2>/dev/null
  exit 1
}

node_major() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null; }

# Node >= 22 first on PATH: the current one when it qualifies, else the newest nvm version that does.
cur="$(command -v node 2>/dev/null)"
major=0
[ -n "$cur" ] && major="$(node_major "$cur")"
case "$major" in ''|*[!0-9]*) major=0 ;; esac
if [ "$major" -lt "$MIN_NODE" ]; then
  best=""
  while IFS= read -r d; do
    m="$(node_major "$d/node")"
    case "$m" in ''|*[!0-9]*) continue ;; esac
    if [ "$m" -ge "$MIN_NODE" ]; then best="$d"; break; fi
  done < <(printf '%s\n' "${NVM_DIR:-$HOME/.nvm}"/versions/node/v*/bin | sort -V -r)
  [ -n "$best" ] || fail "no Node >= $MIN_NODE found (current: ${cur:-none} v$major; looked in ${NVM_DIR:-$HOME/.nvm}/versions/node). Run: nvm install $MIN_NODE"
  export PATH="$best:$PATH"
fi

# Server: project install, plugin data dir install, PATH. An nvm global of any version is only the last resort.
server=""
for c in "$PROJ/node_modules/.bin/typescript-language-server" \
         "${CLAUDE_PLUGIN_DATA:+$CLAUDE_PLUGIN_DATA/node_modules/.bin/typescript-language-server}"; do
  if [ -n "$c" ] && [ -x "$c" ]; then server="$c"; break; fi
done
[ -n "$server" ] || server="$(command -v typescript-language-server 2>/dev/null)"
# Last resort: a global install under any nvm Node version (the user switches versions often); it runs on the Node chosen above.
if [ -z "$server" ]; then
  while IFS= read -r c; do
    if [ -x "$c/typescript-language-server" ]; then server="$c/typescript-language-server"; break; fi
  done < <(printf '%s\n' "${NVM_DIR:-$HOME/.nvm}"/versions/node/v*/bin | sort -V -r)
fi
[ -n "$server" ] || fail "typescript-language-server not found (project node_modules, plugin data dir, PATH). Install: npm i -g typescript-language-server typescript"

# tsserver typings cache stays with the project's other generated state (only where .medusa-ai/ already exists)
[ -d "$PROJ/.medusa-ai" ] && export XDG_CACHE_HOME="$LSP_DIR/xdg-cache"
exec "$server" --stdio
