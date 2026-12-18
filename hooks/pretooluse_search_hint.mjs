#!/usr/bin/env node
// PreToolUse Grep|Bash: a non-blocking, factual note when a search could have been answered exactly by the LSP tool or the
// atlas. Never denies or asks. Active only inside a Medusa project; at most once per session per hint type.
// Hints state facts (what each tool answers); they give no instruction.
import * as c from './lib/common.mjs';

/** Hint types: `symbol` (a bare identifier) and `extension` (a Medusa extension-point word, event name or route path). */
export const HINTS = {
  symbol: 'Symbol questions (definition, references, callers, types of a known symbol) are answered exactly by the LSP tool (goToDefinition, findReferences, hover, workspaceSymbol). "What hook, event, route or workflow exists" is answered by `medusa-atlas search <term>`. Plain text, strings and config are what grep is for.',
  extension: '"What hook, event, route, workflow, subscriber or module exists" is answered from the installed Medusa version by `medusa-atlas search <term>` (file:line, no text noise). Definition, reference and type questions about a known symbol are answered by the LSP tool. Plain text and config are what grep is for.',
};
const BASH_GREP = /(?:^|[;&]\s*)\s*(?:grep|rg|ag)\s+((?:-\S+\s+)*)(?:-e\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))(.*)$/;
const IDENT = /^[A-Za-z_$][\w$]{2,}$/;
const KEYWORD = /^(?:hooks?|events?|routes?|workflows?|steps?|subscribers?|middlewares?|widgets?|links?|modules?|jobs?)$/i;
const EVENT_OR_ROUTE = /^(?:[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+|\/(?:admin|store|auth)\b\S*)$/;
const NOT_CODE = /\.(?:md|json|ya?ml|env|sql|css|html|txt|lock|toml)\b|type[= ]*(?:md|json|yaml|sql|css|html)\b/i;

/** The hint type a Grep/Bash call maps to, or null (no pattern, not code, not a lookup shape). */
export function classify(payload) {
  const ti = payload.tool_input || {};
  let pattern = '', scope = '';
  if (payload.tool_name === 'Grep') {
    pattern = typeof ti.pattern === 'string' ? ti.pattern : '';
    scope = [ti.glob, ti.type && `type=${ti.type}`, ti.path].filter((x) => typeof x === 'string').join(' ');
  } else if (payload.tool_name === 'Bash') {
    const m = BASH_GREP.exec(typeof ti.command === 'string' ? ti.command : '');
    if (!m) return null;
    pattern = m[2] || m[3] || m[4] || '';
    scope = `${m[1]} ${m[5]}`;
  } else return null;
  if (!pattern || NOT_CODE.test(scope)) return null;
  if (KEYWORD.test(pattern) || EVENT_OR_ROUTE.test(pattern)) return 'extension';
  return IDENT.test(pattern) ? 'symbol' : null;
}

export async function decide(payload) {
  const type = classify(payload);
  if (!type || !c.projectFor(payload)) return null;
  const sid = c.sessionKey(payload);
  let first = false;
  c.updateState(sid, (s) => { const seen = (s.search_hints ||= []); if (!seen.includes(type)) { seen.push(type); first = true; } });
  return first ? c.context('PreToolUse', `[search] ${HINTS[type]}`, 600) : null;
}

if (c.isMain(import.meta.url)) await c.run(decide);
