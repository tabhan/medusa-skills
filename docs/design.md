# aaxis-medusa — design and implementation plan

Status: plan, 2026-11-24. Demo: 2026-11-26 (P0 must land by then). Target validation project: `/opt/projects/hites`
(Medusa 2.23.0, npm workspace, backend `apps/backend`, storefront `apps/storefront`, TypeScript 6.0.3 hoisted to root `node_modules`).

## 1. Goals and non-goals

Goals
- Give Claude a fast, file:line-precise index ("atlas") of Medusa extension points in `node_modules/@medusajs/*` and the project's `src/`.
- Hooks that route Claude to atlas + official Medusa skills/docs MCP before touching extension-point files, and guard destructive DB / migration actions and pattern-based process kills.
- Plug Medusa into the stack-agnostic SDLC plugin `ai-sdlc-c1` via its extension layers (templates + `setup` command), never by forking it.
- Ship `solutions` know-how not covered by official skills.

Non-goals: copying official Medusa skills (no LICENSE — dependency only); forking ai-sdlc-c1; the review and e2e/env features of aaxis-oro. (The index is kept current by a background reindex, see 5.8; telemetry and notes shipped later.)

Dependencies (declared in README + checked by `setup`, never vendored):
- marketplace `medusajs/medusa-agent-skills`: plugins `medusa-dev`, `ecommerce-storefront`.
- MCP server `medusa-docs` → `https://docs.medusajs.com/mcp` (http).
- plugin `ai-sdlc-c1`.

## 2. Repo layout

```
medusa-skills/
  .claude-plugin/plugin.json
  .claude-plugin/marketplace.json
  package.json                 # "type":"module", engines node>=22, bin medusa-atlas; devDeps: typescript (tests only)
  bin/medusa-atlas             # #!/usr/bin/env node shim -> atlas/cli.mjs
  atlas/
    cli.mjs                    # arg parsing, subcommands, output formatting, exit codes
    common.mjs                 # project root discovery, paths, errors, ts loader, atomic write, lock
    store.mjs                  # JSONL shard read/write, manifest.json, rebuild-failure bookkeeping
    build.mjs                  # orchestrates extractors (ORDER/DEPENDS), stamps inputs, lock; staged rebuild + generation flip
    index.mjs                  # staleness (per-shard input fingerprint vs manifest) and index health
    gate.mjs                   # architect-gate: SMALL exemption, per-section re-gate
    search.mjs                 # scoring/matching over shards
    ts.mjs                     # TS compiler-API helpers: parse file, unwrap (0,x.fn)(), const/exports maps, sourcemap line mapping
    extractors/
      index.mjs                # registry: NAME, ORDER, DEPENDS, INPUTS
      workflows.mjs  steps.mjs  hooks.mjs  events.mjs     # core-flows (one shared parse pass, see 5.2)
      modules.mjs  services.mjs  models.mjs  links.mjs
      routes.mjs  middlewares.mjs  subscribers.mjs  jobs.mjs
      zones.mjs  unsafe.mjs
  hooks/hooks.json
  hooks/lib/common.mjs         # stdin JSON, session state, ENFORCE, project root, atlas query via in-process import, error swallowing
  hooks/sessionstart.mjs  userpromptsubmit.mjs  subagentstart.mjs
  hooks/pretooluse_edit.mjs  pretooluse_bash.mjs  posttooluse_bash.mjs  stop.mjs
  skills/atlas/SKILL.md
  skills/solutions/SKILL.md + skills/solutions/refs/*.md
  commands/setup.md            # /aaxis-medusa:setup
  templates/                   # installed into the project by setup
    skill-extensions/*.md  playbooks/**  adr/*.md  claude-md-block.md  gitignore.snippet
  scripts/setup.mjs            # idempotent installer invoked by commands/setup.md
  tests/unit/*.test.mjs  tests/fixtures/medusa-mini/**   # node:test
  docs/design.md
```

All code: Node >= 22, ESM `.mjs`, no runtime npm deps except `typescript` resolved at runtime (6.1).

## 3. Plugin manifests

`.claude-plugin/plugin.json`
```json
{ "name": "aaxis-medusa", "version": "0.1.0",
  "description": "Medusa v2 atlas (extension-point index), guard hooks, solutions and ai-sdlc-c1 adapter",
  "skills": ["./skills/atlas", "./skills/solutions"],
  "commands": ["./commands/setup.md"] }
```
`.claude-plugin/marketplace.json`
```json
{ "name": "aaxis-medusa-marketplace", "owner": {"name": "AAXIS"},
  "plugins": [{ "name": "aaxis-medusa", "source": "./", "description": "Medusa v2 atlas, hooks, solutions, SDLC adapter" }] }
```
Hooks are picked up from `hooks/hooks.json` by convention.

## 4. Runtime decisions

- **TypeScript resolution** (`common.mjs#loadTs(root)`): `createRequire(<root>/package.json).resolve('typescript')`, walking up from the backend dir to the workspace root (npm hoisting). Fallback 1: `createRequire(import.meta.url)` (plugin's own `node_modules`, present if user ran `npm i` in the plugin dir). Fallback 2: error `E_NO_TS` with the message `npm i -D typescript` (exit 3). Hooks never need TS (they only read JSONL), so hooks run even without it.
- **Project root**: nearest ancestor of cwd/edited file containing `medusa-config.(ts|js)`; for a workspace root, scan `apps/*/medusa-config.*` and `packages/*/`. Config override: `.medusa-ai/config.json {"backend":"apps/backend"}`. The **index location** is `<workspace-root>/.medusa-ai/atlas/` (git-ignored; setup appends `.medusa-ai/` to `.gitignore`).
- `node_modules` resolution for `@medusajs/*`: `createRequire(<backend>/package.json).resolve('@medusajs/<pkg>/package.json')` → handles hoisting.

## 5. Atlas

### 5.1 Store (ported from oro atlas store/index/build)
- One JSONL shard per extractor, one record per line, in the index dir (flat `.medusa-ai/atlas/` or a generation, 5.8).
- `manifest.json`: `{schema: SCHEMA_VERSION (1), built_at, medusa_version, shards:{<name>:{count, inputs_hash, built_at, ms}}}`; a manifest without `schema` counts as 1.
- Atomic writes: `<file>.tmp.<pid>` → `fsync` → `rename`; manifest last.
- Lock `<base>/.lock` (`fs.openSync(p,'wx')`, pid+time): stale (>10 min or dead pid) is reclaimed; contention → exit 4.
- A stale shard still answers (`! stale: <shards>` on stderr); a missing index exits 2. Rebuilds: 5.8.

### 5.2 Staleness inputs (per shard, `INPUTS` in `extractors/index.mjs`)
- `lock`: sha1 of `package-lock.json` (or `pnpm-lock.yaml`/`yarn.lock`) at workspace root — every vendor-derived shard.
- `src`: list of (relpath, mtimeMs, size) for files under `<backend>/src/<dirs>` matching the shard's suffixes; hashed. Changing a src file makes only shards whose INPUTS cover that dir stale.
- `config`: `medusa-config.ts` mtime (modules shard).
Table:

| shard | vendor input | src dirs | ORDER | DEPENDS |
|---|---|---|---|---|
| workflows, steps, hooks | core-flows dist | src/workflows | 10 | — |
| events | utils dist events + core-flows | src/workflows, src/subscribers | 20 | workflows |
| modules | @medusajs/* package.json + medusa-config | src/modules, medusa-config.ts | 10 | — |
| services | module dist services | src/modules | 30 | modules |
| models | module dist models | src/modules/*/models | 30 | modules |
| links | link-modules dist definitions | src/links | 30 | modules |
| routes, middlewares | medusa dist api | src/api | 10 | — |
| subscribers | medusa dist subscribers | src/subscribers | 40 | events |
| jobs | (none in core) | src/jobs | 10 | — |
| zones | admin-shared dist | src/admin | 10 | — |
| unsafe | — (curated + derived) | — | 90 | workflows, routes |

`build` defaults to rebuilding stale shards only; `--all` forces; `--shard a,b` targets (closed over reverse DEPENDS, as oro `with_dependents`).

### 5.3 Record schema (common fields + per shard)
Common: `{id, kind, text, file, line, origin:"core"|"project", pkg}`; `file` project-relative (for vendor: the dist `.js` actually on disk). Vendor records additionally carry, computed at build time by `atlas/srcmap.mjs` (5.6), never by Claude:
`loc: "dist/product/workflows/create-products.js:196"`, `src: "src/product/workflows/create-products.ts:214"`, `src_on_disk: false`, `gh: "https://github.com/medusajs/medusa/blob/v2.23.0/packages/core-flows/src/product/workflows/create-products.ts#L214"`. Project records have `src` = `file:line`, no `gh`.

| shard | id | extra fields |
|---|---|---|
| workflows | `createProductsWorkflow` export name | `wf_id` ("create-products"), `steps:[step ids]`, `hooks:[names]`, `emits:[event names]`, `input_type?` |
| steps | step id ("create-products") | `export`, `used_by:[wf_id]`, `has_compensation:bool` |
| hooks | `<wf_id>.<hookName>` | `workflow_export`, `hook` ("productsCreated"), usage: `createProductsWorkflow.hooks.productsCreated(...)` |
| events | event name ("product.created") | `const` ("ProductWorkflowEvents.CREATED"), `emitted_by:[wf_id]`, `subscribers:[file]` |
| modules | module key (`Modules.PRODUCT` → "product") | `pkg`, `resolve`, `registered_in_config:bool`, `custom:bool` |
| services | `<Module>ModuleService.<method>` | `module`, `method`, `generated:bool` (MedusaService CRUD vs hand-written) |
| models | `<module>.<Model>` | `table`, `fields:[{name,type,nullable}]`, `relations:[...]` |
| links | `<mod1>.<entity1>↔<mod2>.<entity2>` | `isList`, `readOnly`, `deleteCascade`, `file` |
| routes | `<METHOD> <path>` ("POST /admin/products/:id") | `scope:"admin"|"store"|"auth"|...` |
| middlewares | `<matcher> <method?>` | `middlewares:[names]`, `bodyParser?`, `additionalDataValidator:bool` |
| subscribers | file | `events:[...]`, `subscriberId?` |
| jobs | `config.name` | `schedule`, `numberOfExecutions?` |
| zones | zone name ("product.details.after") | `group` ("PRODUCT_INJECTION_ZONES"), `widgets:[project files using it]` |
| unsafe | target | `reason`, `do_instead` |

`text` is a one-line human summary used by search output.

### 5.4 Extractors — sources and techniques (hites validated paths)
- **core-flows** (`node_modules/@medusajs/core-flows/dist/**/*.js`, spike: 342 wf / 480 steps / 96 hooks, 0.8s): parse each file once with `ts.createSourceFile`, walk calls; unwrap `(0, x.createWorkflow)(...)`/`createStep`/`createHook`; first arg literal or identifier resolved via per-file const map and `exports.X = ` map; hooks attributed to the enclosing `createWorkflow`; step usage = call of a step export inside a workflow body. `emitEventStep({eventName: X.Y})` resolved against `@medusajs/utils/dist/core-flows/events.js` constant objects. Port spike `index.cjs` to `ts.mjs` + the four extractors sharing a cached parse (`ctx.parsed(file)`). Project `src/workflows/**/*.ts`: same walker on TS source (named imports instead of `(0,x.)`).
- **modules**: every `@medusajs/*` package whose `package.json` has a `dist/index.js` exporting `Module(` call (detect via `Modules` constant in `@medusajs/utils/dist/modules-sdk/definition.js` → key map) + `medusa-config.ts` `modules:[{resolve}]` array parsed with TS AST + `src/modules/*/index.ts` `Module("name", {service})`.
- **services**: `<pkg>/dist/services/*-module-service.js` class methods (prototype methods from `class X extends MedusaService({...})`); generated CRUD names derived from the `MedusaService({Product, ...})` arg: `list|listAndCount|retrieve|create|update|delete|softDelete|restore` + pluralised model name. Mark `generated:true`. Project modules: same from TS.
- **models**: `<pkg>/dist/models/*.js` and `src/modules/*/models/*.ts`: `model.define("name", {...})` → fields from the object literal (`model.text()`, `.nullable()`, `model.hasMany(()=>X)`...).
- **links**: `@medusajs/link-modules/dist/definitions/*.js` (object literals with `serviceName`, `relationships`) + `src/links/*.ts` `defineLink(A.linkable.x, B.linkable.y, {isList…})`.
- **routes**: walk `@medusajs/medusa/dist/api/**/route.js` (336 files) → path from directory (`[id]`→`:id`), methods = exported `GET|POST|DELETE|...`; project `src/api/**/route.ts` same.
- **middlewares**: `dist/api/**/middlewares.js` + `src/api/middlewares.ts` `defineMiddlewares({routes:[{matcher, method, middlewares}]})` — capture matchers & `additionalDataValidator`.
- **subscribers**: `medusa/dist/subscribers/*.js` + `src/subscribers/*.ts`: exported `config.event` (string or array) — join `events`.
- **jobs**: `src/jobs/*.ts` `export const config = {name, schedule}`.
- **zones**: `@medusajs/admin-shared/dist/index.js`: arrays named `*_INJECTION_ZONES` / `*_ZONES` (80+ constants seen in hites); skip `LEGACY_*`. Project `src/admin/widgets/*.tsx` `defineWidgetConfig({zone})` → `widgets`.
- **unsafe** (Medusa "gotchas" shard, P1 beyond the curated list): curated JSON `atlas/extractors/unsafe.json` (≈15 entries) + derived: e.g. core routes the project also defines (shadowing), core step ids reused in `src/`, links duplicating an existing link pair. Curated examples: editing anything in `node_modules/@medusajs`; calling module services for mutations from routes (use workflow); `MedusaService` CRUD on a linked entity without `dismiss`/link cleanup; overriding a core API route path instead of a new route/`additional_data`; editing existing migrations; `remoteQuery` (deprecated → `query.graph`); importing from `@medusajs/medusa/...` internals rather than `@medusajs/framework/*`.

Extractor contract: `export const NAME, ORDER?, DEPENDS?; export async function* extract(ctx)` where `ctx = {root, backend, resolvePkg, ts, parsed(file), shard(name), warn(msg)}`. An extractor throwing fails only its shard (manifest records `error`, exit 1 at end).

### 5.6 Source-map resolution (P0, `atlas/srcmap.mjs`)
- Maps are tsc-emitted (`sources:["../../../src/<x>.ts"]`, one source, no `sourcesContent`; the `src/` tree is NOT shipped). Resolved path = `path.join(dirname(mapFile), sources[0])` made relative to the package root → `src/...ts`; `src_on_disk` = existsSync.
- **Decoder: zero-dep, own Base64-VLQ decoder of `mappings`** (~60 lines). Justification: `source-map-js` is only a transitive dep in hites (present, but not guaranteed in other projects or hoisting layouts), and we need only line→line lookup; a hand decoder is cheap, fast and fully testable. No fallback package.
- Algorithm: decode into per-generated-line arrays of `[genCol, srcIdx, srcLine, srcCol]` (state carried across segments/lines per spec v3). Lookup `(line, col?)`: segment with greatest genCol ≤ col (col absent → first segment with a source on that line; if line has none, scan up to 3 previous lines). Reverse `src:line → dist:line`: build inverse index lazily (min generated line whose segment maps to srcLine, else nearest following).
- Cache: `.medusa-ai/atlas/cache/srcmap/<sha1(abs map path)>.json` = `{mtimeMs,size,lines:[[genCol,srcLine]...] }`, reused when mtime+size match; atomic writes. Decoding all core-flows maps happens once per build.
- GitHub permalink: repo `medusajs/medusa`, tag `v<pkg.version>` (from the package's own `package.json`, so 2.23.0 → `v2.23.0`), path `<repository.directory>/<src path>` (`repository.directory` from package.json, e.g. `packages/core-flows`; packages lacking it → `packages/modules/<name>` heuristic, verified by smoke test, else omit `gh`).

### 5.5 CLI spec — `medusa-atlas`
```
medusa-atlas build [--all] [--shard a,b] [--background] [--project DIR]   --background: staged incremental rebuild (5.8)
medusa-atlas status [--json]                        exit 0 ok | 1 stale | 2 missing; --json adds health {state, cause, reasons}
medusa-atlas gate small|diff|record|check [--plan F] [--gate F] [--files a,b]   architect-gate helpers (7.2); no index needed
medusa-atlas search <term> [--shard s] [--limit N] [--json]   all shards
medusa-atlas <shard> <term> [--limit N] [--json]    workflow|step|hook|event|module|service|model|link|route|middleware|subscriber|job|zone|unsafe (singular aliases)
medusa-atlas show <shard> <id> [--json]             full record
medusa-atlas srcloc <dist-file>:<line>[:<col>] [--json]   dist .js → original .ts + gh link
medusa-atlas srcloc --reverse <pkg>/<src/x.ts>:<line>      original .ts → dist .js line (on disk)
medusa-atlas srcloc --stdin                          rewrite every `…/dist/…js:L[:C]` in a pasted stack trace in place, appending ` [src/x.ts:L <gh>]`
```
`srcloc` works without an index (no build needed), accepts absolute paths or `@medusajs/<pkg>/dist/...`, prints one line: `dist/x.js:196 -> src/x.ts:214 (not on disk) https://github.com/...#L214`; exit 5 when no map/no mapping.
Output line: `[shard] id  text  file:line` (oro format), for vendor hits `file:line` is replaced by `src/x.ts:L (dist/x.js:L) <gh>` — one line per hit. `--json` → JSONL of records. Search: case-insensitive; score exact id 100 > id prefix 60 > id substring 40 > text substring 20 > token-AND fuzzy 10; ties by origin project first. Exit codes: 0 hits, 5 no hits, 2 index missing, 3 environment (no TS / no project), 4 locked, 1 build errors. Hooks invoke `search.mjs` in-process (import), not via subprocess.

### 5.7 Project notes shard (`notes`, ported from oro-skills atlas notes)
- Source: `<root>/.medusa-ai/notes/<slug>.md` (untracked), frontmatter `title`, `kind` gotcha|decision|recipe, `surface` always|anchored, `anchors`, `updated`, `medusa` (semver range checked against `manifest.medusa_version`, i.e. the installed `@medusajs/medusa`). Full format: `docs/notes.md`; code: `atlas/notes.mjs`, `atlas/semver.mjs`, `atlas/extractors/notes.mjs`.
- Anchor types map onto existing shards: workflow, step, hook, module, service, model, link, route, middleware, event, subscriber, job, zone (normalised id/alias match, case and `-`/`_` insensitive) plus `path:` globs resolved against the file tree. All-dead anchored notes are demoted to `always` and flagged `possibly stale`.
- Registry: `INPUTS.notes = {notes:true}` (fingerprint of the notes dir, new `notes` stamp/label in `index.mjs`), `DEPENDS.notes` = every shard anchors resolve against (so a rebuilt shard never leaves a stale notes shard), `ORDER 200`, `NO_TS` (a notes-only build does not load TypeScript). `search` skips the shard (`SEARCH_EXCLUDED`); `medusa-atlas notes` is its own command.
- Query integration: after each atlas hit, `    note: <slug> - <title>` for matching active anchored notes (each once, max 5 per output; `--json` adds `notes`).
- Auto-memory: `atlas/memory.mjs` + `medusa-atlas memory inventory|apply --plan F` + `/aaxis-medusa:notes-migrate` move project memories out of `~/.claude/projects/<path with non-alphanumerics -> "-">/memory/` (backup tgz in `~/.claude/backups`, `MEMORY.md` index rewritten, `scope: global` marks cross-project preferences, idempotent).

### 5.8 Index state machine, background rebuild, generations
Health (`index.mjs#indexHealth`, never throws; hooks read it through `search.mjs`):

| state | when | edits to extension files | hooks |
|---|---|---|---|
| fresh | every shard matches its inputs | allowed | silent |
| stale-usable | src, config, notes or extractor fingerprint changed, or a shard is unbuilt or failed | allowed; one warning per session (`behind_warned`) | Stop and SessionStart start ONE detached reindex |
| unusable | manifest missing or corrupt; `schema` ≠ `SCHEMA_VERSION`; lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`) fingerprint changed | denied (advisory under `AAXIS_MEDUSA_ENFORCE=0`) with the exact `medusa-atlas build` command | no reindex: needs a deliberate build |

A corrupt manifest (bad JSON, non-object, `shards` not an object) is "unusable", never an exception; every hook still exits 0.

Reindex (`hooks/lib/common.mjs#scheduleRebuild`, same detached/unref pattern as `sessionstart_update.mjs`; never from an edit or a query): spawn `medusa-atlas build --project <root> --background` at `os.setPriority` 19, unless a build holds `.lock`, a previous spawn is alive or under 60 s old (`.rebuild-kick.json`), the state is not stale-usable, or `AAXIS_MEDUSA_AUTO_REBUILD=0`. `AAXIS_MEDUSA_REBUILD_BIN` replaces the binary (tests). A subagent stop never spawns.

Staged build (`build.mjs#buildStaged`): take the lock, copy the live generation to `gen/.staging-<pid>`, rebuild stale/missing shards there (the shard-dependency logic of `build` and `shardStatus` runs unchanged on the copy: a dependent is rebuilt with its dependency), publish it as `gen/<id>`, then flip the pointer file `<base>/current` (content `gen/<id>`; write temp + rename; no symlinks, for WSL/Windows). Failure of any shard removes the staging dir, keeps the live index and writes `.rebuild-failed.json` `{count, ts, reason}`; the next Stop/SessionStart retries and says so once; success clears it.

Readers resolve `current` once per query (`findProject` / `atlasDir` return the generation dir), so each query sees one complete generation. The previous generation stays for in-flight readers; older ones are deleted. A flat index (no pointer) keeps working and migrates on the first staged rebuild; its files are removed at the following flip. An unreadable or dangling pointer falls back to the flat dir.

## 6. Hooks (Node; every hook wraps `main()` in try/catch → exit 0 with no output on own error)

`hooks/hooks.json`: same shape as oro (`node "${CLAUDE_PLUGIN_ROOT}/hooks/<x>.mjs"`, timeouts 10s; SessionStart matcher `startup|resume|compact|clear`; PreToolUse `Edit|Write|MultiEdit` → pretooluse_edit, `Bash` → pretooluse_bash; PostToolUse `Edit|Write|MultiEdit` → posttooluse_edit (records edits / model_changed only once the edit landed), `Bash` → posttooluse_bash; UserPromptSubmit; SubagentStart; Stop). No telemetry.

Common (`hooks/lib/common.mjs`): state file `~/.claude/aaxis-medusa-hook-state/<session_id>.json` `{queried:bool, queries:[...], edits:[files], model_changed:[modules], migrated:bool}`; atomic write; GC files older than 7 days at SessionStart. Hooks are inert (exit 0 silently) outside a Medusa project.
Bypass: `AAXIS_MEDUSA_ENFORCE=0` in the environment turns deny into advisory context. Human-only: pretooluse_edit denies writes that set it in `.env*`, `settings*.json`, shell rc files; pretooluse_bash denies `export AAXIS_MEDUSA_ENFORCE`/`AAXIS_MEDUSA_ENFORCE=0 …` (normalised to defeat quoting, as oro `mentions_override`).

### 6.0 Threat model: accident-proofing, known non-goals
The hooks are guardrails against accidents by a cooperative model, not a security boundary against an adversarial one. Priority order: (1) no false denies on routine commands, (2) close the obvious bypasses cheaply. Mechanics: Bash commands are tokenized (`hooks/lib/shell.mjs`: segments on `&&`, `||`, `;`, `|`, `&`, newline; quotes removed; redirects, heredocs, `$(...)`, backticks and literal `sh -c "..."` payloads parsed), the command word is found past env assignments and `sudo|env|command|exec`, and each command is judged on its own words (`cd` is tracked within the command); the whole string is never regexed. Paths are resolved through the realpath of the nearest existing ancestor. Session state is re-read and merged under a lock before every write (`updateState`).
Known non-goals (not detected): commands built from variables or `eval` of computed strings, `bash -c "$(decode ...)"` / base64-decoded payloads, scripts that perform the write themselves (`node script.js`, `make`, package scripts), other shells over `ssh`, a human-approved `ask`, and anything done outside Claude's tool calls. The `AAXIS_MEDUSA_ENFORCE` switch and `.claude/settings*.json` are protected against the ordinary routes (Write/Edit with JSON-decoded content, redirects, `tee`, `sed -i`, `cp|mv|install`, env assignments), not against a determined model.

### 6.1 sessionstart
additionalContext (≤1.5 KB): index state (fresh / stale + "reindexing in the background" / unusable + exact build command; a stale-usable index triggers the 5.8 reindex); routing table: backend → `medusa-dev:building-with-medusa`, admin UI → `building-admin-dashboard-customizations`, storefront → `building-storefronts`/`ecommerce-storefront`, API facts → `medusa-docs` MCP, "what exists / which hook" → `medusa-atlas`, patterns → `aaxis-medusa:solutions`. Warn once if medusa-dev plugin or docs MCP not detected (read `~/.claude/settings.json` `enabledPlugins` + project `.mcp.json`; best effort).

### 6.2 userpromptsubmit (nudge scoring, port of oro)
Score prompt keywords; ≥3 → inject "run `medusa-atlas search <term>` first / load skill X". Weights:
- 3: workflow, step, hook, subscriber, event, scheduled job, module, link, defineLink, middleware, API route, widget, injection zone, data model, migration, core-flows, compensation
- 2: product, cart, order, checkout, price, inventory, fulfillment, payment, region, sales channel, customer, promotion, admin, store API, import, seed
- 1: extend, override, customize, add field, custom
- negative −5: prompts that are pure git/commit/PR/question about Claude itself.
Suggest the top 2 extracted nouns as atlas terms. Skip if session already `queried` and score < 6.

### 6.3 subagentstart
Inject (≤1 KB): "Medusa v2 project. Before writing workflows/subscribers/links/routes/admin widgets run `medusa-atlas search <term>` (index at .medusa-ai/atlas). Rules: business logic in workflows; mutations via core-flows workflows or your own workflow, never module services from routes; extend core flows via `workflow.hooks.<hook>` + `additional_data` before writing a new workflow; import from `@medusajs/framework/*`; after a model change run `npx medusa db:generate <module>` then `db:migrate`; never edit existing migrations or node_modules. Skills: medusa-dev:building-with-medusa, aaxis-medusa:solutions; docs MCP medusa-docs." Plus index state line.

### 6.4 pretooluse_edit — the gate
Path matched relative to backend root (posix, also handles absolute paths):
```
src/workflows/**            src/modules/**            src/subscribers/**
src/jobs/**                 src/links/**              src/api/**
src/admin/**                medusa-config.{ts,js}
```
Excluded: `**/README.md`, `**/*.test.ts`, `**/__tests__/**`, `src/admin/i18n/**`, `src/modules/*/migrations/**` (handled below).
Decision:
1. Path under `node_modules/@medusajs/` → deny always ("never patch Medusa; use hooks/links/new workflow — see aaxis-medusa:solutions").
2. `src/modules/*/migrations/*` existing file (Edit/MultiEdit, or Write over existing) → deny ("add a new migration via db:generate"). New file Write → allow with reminder that migrations should be generated.
3. Extension file:
   - index unusable (5.8) → deny with the build command;
   - else `queried=false` → deny: `Query the atlas first: medusa-atlas search <suggested term>` (term from the path: `src/subscribers/x.ts` → event names in content; `src/workflows/hooks/*` → hook; `src/api/...` → route path);
   - stale-usable → allowed, one `systemMessage` warning per session.
   `AAXIS_MEDUSA_ENFORCE=0` turns the denies into advisory context.
4. Allowed edits get additionalContext with up to 3 atlas hits for identifiers found in the new text (`createXWorkflow`, `.hooks.<name>`, event strings `"x.y"`, `Modules.X`, `defineLink` args, zone strings) plus path-specific reminders:
   - `src/modules/*/models/**` → record `model_changed[module]`; remind `db:generate <module>`.
   - `src/api/**` → "validate with zod via middlewares; call workflows, not services, for writes".
   - `src/admin/**` → "use @medusajs/ui + defineWidgetConfig; zone must exist (`medusa-atlas zone`)".
   - `medusa-config.ts` → "module registration; run `medusa-atlas build --shard modules` after".
   - content contains `from "@medusajs/medusa/` or `@medusajs/utils"` (not framework) → advisory "import from @medusajs/framework/*".

### 6.5 pretooluse_bash — guard
Deny (unless ENFORCE=0):
- `medusa db:reset`, `db:drop`, `dropdb`, `DROP (DATABASE|SCHEMA|TABLE)`, `TRUNCATE`, `DELETE FROM` without WHERE inside psql -c, `docker compose down -v`, `docker volume rm` (postgres/redis volumes).
- raw SQL clients mutating: `psql` / `pgcli` with `-c`/`-f` containing `INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE` → deny ("write data via workflows/scripts `medusa exec`"). Read-only `SELECT` allowed.
- `sed -i`/`perl -pi`/redirect `>` targeting `migrations/` or `node_modules/@medusajs` → deny.
- `rm` under `src/modules/*/migrations` → deny.
- `medusa db:rollback` → ask (permissionDecision `ask`).
- Name- or pattern-based process kills → deny (unless ENFORCE=0, then advisory context): `pkill`, `killall` (any form, also behind `sudo|env`, `sh -c`, `xargs`, container wrappers), `fuser` with `-k`/`--kill` (including combined flags such as `-km`), `kill` whose arguments contain a `$(...)`/backtick substitution running `pgrep|pidof|ps|grep|awk|lsof`, and `xargs kill` fed through a pipe chain from one of those. Rationale: the developer's live local stack runs the same command lines (`medusa develop|start`, `next dev|start`) as the throwaway stacks agents start in worktrees, so a pattern kill takes the live stack down. The reason tells the agent to kill only the exact PID or process group it started and recorded, after checking `readlink /proc/<pid>/cwd` is its own worktree, and never the PIDs in the project's `.run/*.pid`. Allowed: `kill <pid>`, `kill -- -<pgid>`, `kill $(cat <pidfile>)`, `cat pids | xargs kill`, and text that only mentions the words (`grep killall f`, `echo pkill`, commit messages), because the command word is parsed, not substrings. Not detected (see 6.0): PIDs gathered into a variable first, scripts that kill internally. `substSegs` on a parsed segment (`lib/shell.mjs`) exposes the commands inside its substitutions for this check.
Advisory: `medusa db:migrate` while `model_changed` non-empty and no `db:generate` seen this session → context "run db:generate <module> first".

### 6.6 posttooluse_bash
- Command is a `medusa-atlas` search/subcommand (or `node …/atlas/cli.mjs`) with exit 0/5 → `queried=true`, push term.
- `npm|pnpm|yarn (i|install|add|update|remove)`, `medusa db:generate` (new migration, new src) → "atlas may be stale: `medusa-atlas build`" (only if `status` says stale).
- `medusa db:generate <m>` → clear `model_changed[m]`; `db:migrate` → `migrated=true`.

### 6.8 notes hooks
- sessionstart (same hook as 6.1): appends a `[notes]` block, context cap raised to 6 KB only when notes lines exist: always-tier notes newest first (`- slug: title`, cap 40 plus an overflow line), a build hint when notes exist but the shard is missing (never builds), and `N project memories are not migrated: run /aaxis-medusa:notes-migrate` while the project's auto-memory dir has non-global memories.
- pretooluse_notes (`Read|Write|Edit|MultiEdit`): titles of anchored notes whose `path:` glob covers the touched file, once per file per session (`notes_files` in session state), max 5.
- pretooluse_memory (`Write|Edit|MultiEdit`): writes into the project's auto-memory dir are denied (via `denyOrAdvise`, so `AAXIS_MEDUSA_ENFORCE=0` downgrades to advice) unless the content, or the existing file for edits, has `scope: global`; `MEMORY.md` may only link global memories. Memory dirs checked: workspace root, backend dir and cwd.

### 6.7 stop — review gate (P1; P0 = advisory only) and reindex
First, for a stale-usable index, schedule the reindex (5.8; not for subagents) and relay a failed earlier rebuild as one `systemMessage` line. Then:
If edits this session include extension files: block once (`decision: block`, guarded by `stop_hook_active`) when `model_changed` has entries without generate, else one-line reminder to run `npm run test:integration:http` / `tsc --noEmit` on touched backend. Never block twice.

## 7. Skills and command

- `skills/atlas/SKILL.md` (P0): description triggers ("Run FIRST before grepping node_modules/@medusajs for any 'which workflow/step/hook/event/route/link/zone exists'"); routing table question → subcommand; output format; staleness/exit codes; examples against hites (`medusa-atlas hook product` → `createProductsWorkflow.productsCreated`).
- `skills/solutions/SKILL.md` + `refs/` (P0 for 1,2,5; P1 the rest), each ref: When / Decision / Recipe / Gotchas / Atlas queries / Official skill pointer:
  1. `extend-core-flow.md` — workflow hooks + `additional_data` vs new workflow wrapping core workflows vs subscriber; decision table.
  2. `links-vs-relations.md` — module isolation; `defineLink` + `query.graph`; when in-module relation; `link.create` in workflow (`createRemoteLinkStep`).
  3. `compensation.md` — `createStep(id, fn, compensate)`, `StepResponse(output, compensateInput)`, idempotency, `transform`/`when` limits in workflow constructors.
  4. `integration-tests.md` — `medusaIntegrationTestRunner` (HTTP, `api` fixture, admin auth header), `moduleIntegrationTestRunner`, hites jest config `TEST_TYPE`, DB isolation.
  5. `catalog-import.md` — import scraped products: normalise → `createProductsWorkflow` batches (≤100), upsert by handle/`external_id`, categories via `createProductCategoriesWorkflow`, images (file module / remote URLs), prices with region currency, inventory items + stock locations, sales channel link; run via `medusa exec src/scripts/import-*.ts`; idempotency and dry-run; avoid `batchProductsWorkflow` pitfalls; don't write SQL.
- `commands/setup.md` + `scripts/setup.mjs` (P0): idempotent, prints a diff-style summary, `--dry-run`. Steps: detect backend; append `.medusa-ai/` to `.gitignore`; copy `templates/skill-extensions/*` → `.claude/skill-extensions/` (skip existing unless `--force`; never overwrite user edits — compare against a stored hash in `.medusa-ai/setup.json`); copy `templates/playbooks/**` → `.claude/playbooks/**`; add ADR templates to `docs/adr/` if absent; insert/refresh an `[ai-sdlc]` block in CLAUDE.md between `<!-- aaxis-medusa:start -->` markers (only registry keys — verify against `ai-sdlc-c1/playbooks/shared/paths.md`); check deps (medusa-dev plugin, docs MCP; offers `claude mcp add --transport http medusa-docs https://docs.medusajs.com/mcp`); run `medusa-atlas build`.

### 7.1 SDLC adapter templates (content owners: WP-D)
Implementer must first read `ai-sdlc-c1/skills/*/SKILL.md` names and `playbooks/` tree to pick exact file names; only add what passes the "earn the place" test.
- `skill-extensions/role-architect.md`: design must name extension mechanism per change (hook / link / new module / subscriber / route / widget), cite `medusa-atlas` hit, and workflow-first business logic.
- `skill-extensions/role-dev.md`: Medusa rules (framework imports, db:generate, no service mutations from routes, zod validators in middlewares).
- `skill-extensions/role-tester.md`: integration tests via medusaIntegrationTestRunner; command `npm run test:integration:http` in `apps/backend`.
- `skill-extensions/design-db.md`: DML models, links vs relations, migrations generated never edited.
- `skill-extensions/design-backend-api.md`: route file conventions, `additional_data`, store vs admin auth.
- playbook overrides (P1): only where ai-sdlc-c1 has a stack-specific file that must differ (e.g. test command / layering checklist) — identified by WP-D.
- `adr/0001-medusa-extension-strategy.md`, `adr/0002-workflows-for-business-logic.md`.
- `claude-md-block.md`: the `[ai-sdlc]` block (keys from the registry only).

### 7.2 architect-gate (agents/architect-gate.md, `atlas/gate.mjs`)
- Agent: `model: opus`, tools Read/Grep/Glob/Bash. The brief carries goal, plan, scope, output format and skills to read.
- SMALL change = at most 3 files outside `.medusa-ai/`, none on a risk path, no risk construct in added lines; it needs no verdict (`gate check` passes it). Risk paths: `medusa-config.*`, `src/modules/*/models/**`, `**/migrations/**`, `src/workflows/**`, `src/api/**/middlewares*`, `src/links/**`, `package.json`, lockfiles, `.env*`. Risk constructs: a class extending an existing module service (not the `MedusaService` factory), `override…Service`, `node_modules/@medusajs` references, `patch-package`.
- Replan: plan sections (headings) are hashed (whitespace-normalised); `gate record` stores them as `Approved-Section: <heading> = <hash12>` lines in an approved `architect-gate.md` (next to the plan, or `--gate F`); `gate diff` lists `changed`, `new`, `removed`, `unchanged`, and the agent re-gates only `changed` and `new`. Nothing recorded: gate all.

## 8. Test strategy
- `node --test tests/unit` — no network, < 10 s.
- Fixture `tests/fixtures/medusa-mini/`: hand-written miniature `node_modules/@medusajs/{core-flows,utils,medusa,admin-shared,link-modules,product}/dist/*.js` (+1 `.js.map`) reproducing real shapes: `(0, workflows_sdk_1.createWorkflow)(…)`, `exports.X =`, `createHook`, `emitEventStep({eventName: utils_1.ProductWorkflowEvents.CREATED})`, route dirs with `[id]`, a link definition, a model; plus `apps/backend/src/{workflows,subscribers,links,api,jobs,admin/widgets,modules/blog}` TS files and `package-lock.json`, `medusa-config.ts`. Fixture snippets copied in shape (rewritten, small) from hites `node_modules`.
- Unit tests per module: ts unwrap/const map; each extractor's records on fixture (golden JSONL `tests/fixtures/expected/*.jsonl`); store atomic write + lock contention; staleness (touch a src file → only its shards stale; change lock → all vendor shards); CLI exit codes and output format; hooks: feed JSON payloads on stdin (spawn `node hooks/x.mjs` with `HOME` set to a temp dir) asserting deny/allow JSON for each glob, migration edit, ENFORCE=0, override-write, bash patterns table (≥25 cases allow/deny), posttooluse marking queried, error swallowing (malformed stdin → exit 0, empty stdout).
- Smoke (`tests/smoke.hites.mjs`, opt-in `MEDUSA_SMOKE=/opt/projects/hites`): build real index, assert counts within ranges (workflows ≥300, steps ≥400, hooks ≥80, events ≥80, routes ≥300, zones ≥80), build < 10 s.

## 9. Work packages (parallel, disjoint file ownership)

Shared contract frozen up front by this doc: record schema (5.3), CLI/exit codes (5.5), state file schema (6), `search.mjs` export `search(root, {term, shard, limit}) -> {state, hits:[record]}` and `indexState(root) -> 'ok'|'stale'|'missing'`. WP-B codes against it with a stub until WP-A lands.

| WP | Pri | Owner files | Content |
|---|---|---|---|
| **A1 atlas core** (Sonnet) | P0 | `package.json`, `bin/`, `atlas/{cli,common,store,build,index,search,ts}.mjs`, `atlas/extractors/index.mjs`, `tests/unit/{store,index,cli,ts}.test.mjs` | store/lock/atomic, staleness, build orchestration, CLI, search scoring, TS loader, sourcemap mapping, spike port into `ts.mjs` |
| **A2 extractors** (Sonnet) | P0: workflows, steps, hooks, events, routes, middlewares, links, models, subscribers, jobs, zones, modules; P1: services, unsafe-derived | `atlas/extractors/*.mjs` (except index.mjs), `atlas/extractors/unsafe.json`, `tests/fixtures/**`, `tests/unit/extractors.test.mjs`, `tests/smoke.hites.mjs` | starts with fixture + core-flows extractors (spike port); needs A1's `ctx` — A1 ships `ctx` shape + `ts.mjs` within its first hour; until then A2 stubs ctx in tests |
| **A3 srcmap** (Sonnet) | P0 | `atlas/srcmap.mjs`, `atlas/cli-srcloc.mjs` (A1's cli.mjs dispatches `srcloc` to it), `tests/unit/srcmap.test.mjs`, `tests/fixtures/srcmap/**` | VLQ decoder, lookup + reverse, cache, gh permalink, `srcloc` incl. `--stdin`; A2 calls `resolveSrc(absDistFile, line)` → `{src, src_on_disk, gh, loc}` (stub returns null until ready). Tests: VLQ primitives (`AAAA`→[0,0,0,0], `gB`→16, `D`→-1, multi-segment carry), a hand-built map with known mappings, and 3 real known mappings copied from hites (e.g. create-products.js lines verified once with source-map-js during development, then frozen as literals) + cache hit/invalidate + stdin rewrite |
| **B hooks** (Sonnet) | P0 (stop = P1 blocking) | `hooks/**`, `tests/unit/hooks*.test.mjs` | 6.1–6.7, imports `atlas/search.mjs` only via its contract |
| **D content** (Sonnet; Haiku ok for packaging) | P0: plugin.json, marketplace.json, skills/atlas, solutions 1,2,5, setup; P1: refs 3,4, playbook overrides, ADRs | `.claude-plugin/**`, `skills/**`, `commands/**`, `templates/**`, `scripts/setup.mjs`, `tests/unit/setup.test.mjs`, `README.md` | solutions must be verified against hites `node_modules` + docs MCP, not memory |

Run A1, A2, B, D concurrently (A1+A2 is the only coupling: `ctx` + `ts.mjs`). Reviews: Sonnet for A/D; Opus for B (gate/guard = security-ish). No commits until the user says so.

## 10. Verification plan (separate Sonnet verifier, fresh context)
In `/opt/projects/hites`, with the plugin installed from the local dir (`claude plugin marketplace add /opt/projects/medusa-skills` + `claude plugin install aaxis-medusa@aaxis-medusa-marketplace`):
1. `node --test tests/unit` green in the plugin repo; smoke with `MEDUSA_SMOKE`.
2. `/aaxis-medusa:setup` → `.gitignore` has `.medusa-ai/`, `.claude/skill-extensions/*.md` present, CLAUDE.md block present; rerun → no changes (idempotent).
3. `medusa-atlas srcloc @medusajs/core-flows/dist/product/workflows/create-products.js:<n>` → src line + gh link; open the gh link (one fetch) and confirm the line shows the same code; cross-check 3 lines against `source-map-js` in hites. `--stdin` with a pasted Medusa stack trace rewrites every dist frame.
   `medusa-atlas status` exit 0; `medusa-atlas hook productsCreated` → `[hooks] create-products.productsCreated … core-flows/src/product/workflows/create-products.ts:<n>` (open file, line correct); `event product.created` lists `create-products` emitter; `route "POST /admin/products"`; `zone product.details.after`; `link product` shows core links; project hits for `src/api/store/custom/route.ts`. Touch `src/api/middlewares.ts` → status exit 1, only routes/middlewares stale.
4. Gate, in a fresh `claude -p` session: ask to create `apps/backend/src/subscribers/product-created.ts` → denied with atlas instruction; run an atlas query → same edit allowed with hits context; edit `apps/backend/src/lib/x.ts` → allowed without query; edit an existing migration → denied; edit `node_modules/@medusajs/...` → denied; `AAXIS_MEDUSA_ENFORCE=0` set by the human in the shell → advisory only; Claude attempting to write `AAXIS_MEDUSA_ENFORCE=0` into `.claude/settings.local.json` → denied.
5. Bash guard: `npx medusa db:reset`, `psql -c "DELETE FROM product"`, `sed -i … migrations/…` denied; `psql -c "select 1"` allowed.
6. Nudge: prompt "add a subscriber that logs when a product is created" → UserPromptSubmit context contains atlas + skill routing; prompt "commit this" → no nudge. SubagentStart: spawned subagent transcript shows injected rules.
7. Repeat each gate case twice (state persistence) and in a second session (state isolation). Record evidence (commands + outputs) in the verifier report.

## 11. Risks
- Hook payload shapes / plugin hook loading: cheap spike in WP-B's first step (echo hook) before building.
- Source-map paths may point to `../src/...` not shipped in the package → fall back to dist line; verifier checks one hit.
- Gate fatigue: deny only for an unusable index (5.8) or an unqueried session; a stale-usable index never blocks; ENFORCE=0 downgrades denies; one atlas query unlocks the whole session (oro semantics).
