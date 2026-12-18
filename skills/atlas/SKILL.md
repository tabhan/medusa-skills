---
name: atlas
description: >-
  Run FIRST, before grepping or reading node_modules/@medusajs, for any Medusa v2 "which workflow / step / hook /
  event / module / service / data model / link / API route / middleware / subscriber / job / admin injection zone
  exists or should I hook into" question: `medusa-atlas <subcommand> <term>` answers from an index of
  node_modules/@medusajs/* and the project's src/ with file:line (plus the original .ts line and a GitHub permalink for
  vendor code). Use it before writing a workflow hook, subscriber, link, route, middleware, scheduled job, admin
  widget or custom module, and at design time. Run `medusa-atlas unsafe <term>` before overriding anything core.
---

# atlas

Generated index of Medusa v2 extension points. It answers "which hook / event / route already exists?" with a
precise location instead of grepping 340 workflows by hand. It indexes the **installed** version, so it beats memory
and docs for "does this exist in this project".

## Routing: question -> command

| Question | Command |
|----------|---------|
| Which hook can I consume to change what a core workflow does? | `medusa-atlas hook <workflow or hook fragment>` (e.g. `hook product` lists `createProductsWorkflow.productsCreated`) |
| Which workflow does an action? What steps and hooks does it have? | `medusa-atlas workflow <fragment>` |
| Which step can I reuse inside my own workflow? | `medusa-atlas step <fragment>` |
| Which event is emitted, by what, and who already listens? | `medusa-atlas event <name-fragment>` (e.g. `event product.created`) |
| Which module / service method / model exists? | `medusa-atlas module <f>` · `service <f>` · `model <f>` |
| Which links already connect two modules? | `medusa-atlas link <module-or-model>` |
| Which core API route exists / does my route shadow one? | `medusa-atlas route "POST /admin/products"` (or a path fragment) |
| Which middleware / validators apply to a path? | `medusa-atlas middleware <matcher fragment>` |
| Existing subscriber or scheduled job in this project? | `medusa-atlas subscriber <event>` · `job <name>` |
| Which admin injection zone can a widget target? | `medusa-atlas zone <fragment>` (e.g. `zone product.details`) |
| Is it safe to override / replace / patch this? | `medusa-atlas unsafe <term>` |
| Unsure which category | `medusa-atlas search <term>` (all shards, ranked) |
| Full record of one hit | `medusa-atlas show <shard> <id>` |
| Where is this `dist/...js:line` (stack trace frame) in the original source? | `medusa-atlas srcloc <dist-file>:<line>` or pipe a stack trace to `medusa-atlas srcloc --stdin` |
| Project knowledge that is not code (env facts, gotchas, decisions, recipes) | `medusa-atlas notes [term] [--always\|--anchored\|--lint] [--all]`; anchored notes also appear under atlas hits as `    note: <slug> - <title>` (read `.medusa-ai/notes/<slug>.md`). Format: `docs/notes.md` |
| Is the index fresh? Is this change SMALL (no architect-gate needed)? | `medusa-atlas status` (exit 0 ok, 1 stale, 2 missing) · `medusa-atlas gate small` |

Shard names have singular aliases (`hook`/`hooks`, `route`/`routes`, ...). Add `--limit N` to cap output and `--json`
for JSONL records.

## Reading a hit

One line per hit: `[shard] id  text  location`. For vendor code the location is
`src/<x>.ts:L (dist/<x>.js:L) <github permalink>`: the `.ts` path is the original source (the package does not ship
`src/`), the `dist` path is what is on disk under `node_modules`, the permalink is pinned to the installed tag. Open
the `dist` file at that line for the real signature, or the permalink for the readable source. Treat a hit as a
pointer, not a contract: read the code before relying on an input shape. Project hits show `src/...:line` directly.

## Rules

- Reuse an existing hook or event before writing a new workflow or subscriber; only go further when atlas has no hit.
  Decision guide: the solutions skill, `refs/extend-core-flow.md`.
- Record shapes: a workflow hook is consumed as `<workflowExport>.hooks.<hook>(handler, compensation?)`; one handler
  per hook per project (a second registration throws at boot).
- `unsafe` lists gotchas, not just classes: editing `node_modules/@medusajs`, mutating through module services from
  routes, shadowing a core route path, deprecated `remoteQuery`, importing `@medusajs/medusa/...` internals instead of
  `@medusajs/framework/*`. Read its `do_instead` column.
- Index states (`medusa-atlas status`: exit 0 fresh, 1 stale, 2 missing): **fresh** is silent. **Stale-usable** (src,
  config, notes or extractor changed; `! stale: <shards>` on stderr) still answers and never blocks edits; hooks warn once
  per session and the Stop / SessionStart hooks start one detached incremental rebuild (a new generation replaces the
  old index only on success; a failure keeps the old index and is reported next time). **Unusable** (manifest missing or
  corrupt, schema mismatch, lockfile changed) denies edits to extension files until `medusa-atlas build`. Rebuild by hand
  with `medusa-atlas build` (stale shards only; `--all` forces, `--shard a,b` targets), mandatory after `npm install`.
- Exit codes: 0 hits, 5 no hits (a real answer: nothing exists, so you may add it), 2 index missing (run
  `medusa-atlas build`), 3 environment (no project found, or `typescript` missing: `npm i -D typescript`), 4 another
  build holds the lock, 1 a shard failed to build.
- The index lives in `<workspace-root>/.medusa-ai/atlas/` and is git-ignored. In a monorepo the backend is found from
  `apps/*/medusa-config.*`; override with `.medusa-ai/config.json` `{"backend": "apps/backend"}` or `--project DIR`.
- If `medusa-atlas` is not on PATH use `node "${CLAUDE_PLUGIN_ROOT}/bin/medusa-atlas"`.
- Investigation counts: run atlas before reading `node_modules/@medusajs`, not only before editing. Subagents get this
  reminder from the SubagentStart hook.

## Atlas, LSP and grep

Three tools, three questions; pick by the question, not by habit.

| Question | Tool |
|----------|------|
| What exists: which hook, event, route, workflow, step, subscriber, link, module in the installed Medusa and this project? | `medusa-atlas search <term>` (or the specific subcommand) |
| Where exactly is this known symbol defined, who references or calls it, what is its type? | the `LSP` tool (goToDefinition, findReferences, hover, workspaceSymbol, incomingCalls) |
| Where does this text, string, comment or config key occur? | grep |

- Locations: the atlas index lives in `<root>/.medusa-ai/atlas`; the plugin's TypeScript language server keeps its state
  (typings cache, `wrapper.log` when it cannot start) in `<root>/.medusa-ai/lsp/`. Both are git-ignored.
- The plugin declares the server (`lspServers.medusa-typescript`, `.ts .tsx .js .jsx .mts .cts .mjs .cjs`). A
  SessionStart hook installs `typescript-language-server` and `typescript` into the plugin data dir in the background
  (first start needs network). The wrapper (`bin/lsp-ts.sh`) looks in the project `node_modules/.bin`, then the plugin
  data dir, then PATH, and runs it under Node >= 22 (the newest nvm install when the current node is older). If it cannot
  start, read `<root>/.medusa-ai/lsp/wrapper.log`.
- Git worktrees: `.medusa-ai/` is git-ignored, so a new worktree has no atlas index and no LSP state. In each worktree,
  install dependencies with the project's package manager (for example `pnpm install`), then run `medusa-atlas build`.
  Do not copy another checkout's `.medusa-ai/`: the index is tied to that checkout's lockfile and paths. The LSP state
  is created per root in `<root>/.medusa-ai/lsp/`. Start Claude inside the worktree so the project root resolves to it.
- Rebuild the atlas after `npm install` (`medusa-atlas build`); the LSP needs no build.
- Disable the official `typescript-lsp@claude-plugins-official` plugin: two language servers registered for `.ts` have
  undefined precedence, so either could answer.
- A PreToolUse hook adds a short note (once per session per kind) when a Grep or Bash grep/rg/ag looks like a symbol or
  extension-point lookup; it never blocks the search.

## Examples

```bash
medusa-atlas hook product          # [hooks] create-products.productsCreated ... createProductsWorkflow.hooks.productsCreated(...)
medusa-atlas event product.created # emitted by create-products; lists subscribers in src/
medusa-atlas route "POST /admin/products"
medusa-atlas zone product.details.after
medusa-atlas link product          # core links of the product module
medusa-atlas srcloc @medusajs/core-flows/dist/product/workflows/create-products.js:196
```

Then pick the mechanism with the solutions skill and the official `medusa-dev:building-with-medusa` skill; API facts
that atlas does not hold (zod rules, query operators, config options) come from `node_modules/@medusajs/<pkg>/AGENTS.md`
or the `medusa-docs` MCP server.
- Plan gate: the read-only `aaxis-medusa:architect-gate` agent re-runs the atlas queries a plan cites and rejects an
  uncited or inappropriate extension-point choice; run it on a design/plan before building. SMALL changes skip it
  (`medusa-atlas gate small`); a replan re-gates only changed sections (`medusa-atlas gate diff|record --plan <plan>`).
- Project notes: when a hit is followed by `    note: <slug> - <title>`, read that note before editing the code it
  covers. Never save project knowledge to Claude's auto-memory (a hook denies it); write
  `.medusa-ai/notes/<slug>.md` (no secrets), or run `/aaxis-medusa:notes-migrate` when the session start says
  memories are unmigrated. After adding notes run `medusa-atlas build --shard notes`.
