#!/usr/bin/env node
// UserPromptSubmit: keyword nudge scoring (design 6.2).
import * as c from './lib/common.mjs';

// [regex source, weight, atlas term]
const KEYWORDS = [
  ['workflows?', 3, 'workflow'], ['steps?', 3, 'step'], ['hooks?', 3, 'hook'], ['subscribers?', 3, 'subscriber'], ['events?', 3, 'event'],
  ['scheduled jobs?|cron jobs?', 3, 'job'], ['modules?', 3, 'module'], ['links?|defineLink', 3, 'link'], ['middlewares?', 3, 'middleware'],
  ['api routes?|routes?', 3, 'route'], ['widgets?', 3, 'zone'], ['injection zones?|zones?', 3, 'zone'], ['data models?|models?', 3, 'model'],
  ['migrations?', 3, 'model'], ['core-flows', 3, 'workflow'], ['compensation', 3, 'step'],
  ['products?', 2, 'product'], ['carts?', 2, 'cart'], ['orders?', 2, 'order'], ['checkout', 2, 'cart'], ['pric(?:e|es|ing)', 2, 'price'],
  ['inventory', 2, 'inventory'], ['fulfil+ment', 2, 'fulfillment'], ['payments?', 2, 'payment'], ['regions?', 2, 'region'],
  ['sales channels?', 2, 'sales-channel'], ['customers?', 2, 'customer'], ['promotions?', 2, 'promotion'], ['admin', 2, 'zone'],
  ['store api', 2, 'route'], ['import(?:s|ing)?', 2, 'product'], ['seed(?:s|ing)?', 2, 'product'],
  ['extend', 1, null], ['override', 1, null], ['customi[sz]e', 1, null], ['add (?:a )?fields?', 1, null], ['custom', 1, null],
].map(([re, w, term]) => [new RegExp(`\\b(?:${re})\\b`, 'i'), w, term]);

// A prompt only counts as Medusa work if it carries at least one Medusa-specific term: generic words
// ("next step", "link me the docs", "custom", "admin") never reach the threshold on their own.
const ANCHOR = /\b(?:medusa|medusajs|workflows?|subscribers?|defineLink|core-flows|compensation|api routes?|store api|admin api|admin (?:widgets?|routes?|ui)|injection zones?|scheduled jobs?|sales channels?|middlewares\.ts|additional_data)\b|@medusajs|\.hooks\.|\b(?:create|update|delete)\w*(?:Workflow|Step)\b/i;

const NEGATIVE = [
  /^\s*(?:please\s+)?(?:\/?commit|git\s|push\b|open (?:a |the )?(?:pr|pull request)|create (?:a |the )?(?:pr|pull request)|merge\b|rebase\b|squash\b|amend\b)/i,
  /\b(?:claude code|claude\.md|your (?:skills|tools|plugins|hooks)|what can you do|who are you|slash command)\b/i,
];

export function score(prompt) {
  let total = 0;
  const found = [];
  for (const [re, w, term] of KEYWORDS) if (re.test(prompt)) { total += w; if (term) found.push([w, term]); }
  if (NEGATIVE.some((r) => r.test(prompt))) total -= 5;
  if (!ANCHOR.test(prompt)) return { score: Math.min(total, 2), terms: [] };
  const terms = [];
  for (const [, t] of found.sort((a, b) => b[0] - a[0])) if (!terms.includes(t)) terms.push(t);
  return { score: total, terms: terms.slice(0, 2) };
}

function skillHint(prompt) {
  if (/\b(?:admin|widgets?|zones?)\b/i.test(prompt)) return 'building-admin-dashboard-customizations';
  if (/\bstorefront\b/i.test(prompt)) return 'building-storefronts';
  return 'medusa-dev:building-with-medusa';
}

export async function decide(payload) {
  const prompt = String(payload.prompt || '');
  if (!prompt) return null;
  const project = c.findProject(payload.cwd || process.cwd());
  if (!project) return null;
  const { score: s, terms } = score(prompt);
  if (s < 3) return null;
  const [, state] = c.loadState(c.sessionKey(payload));
  if (state.queried && s < 6) return null;
  const searches = (terms.length ? terms : ['<term>']).map((t) => `\`medusa-atlas search ${t}\``).join(' and ');
  return c.context('UserPromptSubmit',
    `[aaxis-medusa] Medusa task (score ${s}). Before grepping node_modules/@medusajs or writing code, run ${searches} to see which workflow/hook/event/route/link already exists. ` +
    `Load skill ${skillHint(prompt)}; patterns: aaxis-medusa:solutions; API facts: medusa-docs MCP.`);
}

if (c.isMain(import.meta.url)) await c.run(decide);
