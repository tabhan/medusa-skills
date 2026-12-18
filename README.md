# aaxis-medusa

Claude Code plugin for Medusa v2 projects: an extension-point index ("atlas"), guard hooks, task-indexed solution
knowledge, and an adapter that plugs Medusa into the stack-agnostic SDLC plugin `ai-sdlc-c1`. Design and rationale:
[docs/design.md](docs/design.md).

## What you get

| Part | What it does |
|---|---|
| `medusa-atlas` CLI + `atlas` skill | `medusa-atlas hook product`, `event product.created`, `route "POST /admin/products"`, `zone ...`, `link ...`, `srcloc ...`: where each workflow, step, hook, event, route, link, zone lives in `node_modules/@medusajs/*` and in your `src/`, with file:line (original `.ts` line and a GitHub permalink for vendor code) |
| Hooks | route Claude to the atlas and the official Medusa skills before it edits extension-point files; guard destructive database and migration commands and name/pattern-based process kills (`pkill`, `killall`, `fuser -k`, `kill $(pgrep ...)`, `pgrep ... | xargs kill`: they take down the developer's live local stack; kill only the exact PID or process group you started; `AAXIS_MEDUSA_ENFORCE=0` turns denials into advice); keep the atlas current: a stale-usable index never blocks edits and is rebuilt by one detached background reindex (Stop / SessionStart), while an unusable one (manifest missing or corrupt, schema mismatch, lockfile changed) denies extension edits until `medusa-atlas build`; see [docs/design.md](docs/design.md) 5.8 |
| `testing` skill | rules, parallelism, isolated e2e harness and conformance (waivers) for Medusa + Payload + Next tests: playwright-bdd seeders, worker namespaces, guard, reference host |
| `solutions` skill | decision guides verified against Medusa 2.23: extending core flows (hook vs new workflow vs subscriber), links vs relations, importing an external catalog, compensation, integration tests |
| Project notes | `<project>/.medusa-ai/notes/<slug>.md` (untracked): gotchas, decisions, recipes anchored to workflows, steps, modules, routes, events, subscribers, links or path globs. `medusa-atlas notes`, shown next to atlas hits (`    note: <slug> - <title>`) and injected at session start; see [docs/notes.md](docs/notes.md) |
| `/aaxis-medusa:notes-migrate` | moves project knowledge out of Claude's auto-memory into notes (classify, confirm, apply); a hook then blocks new project memories |
| agent `architect-gate` | Read-only PLAN-phase gate (model opus): every extension-point choice (workflow hook vs new workflow vs subscriber, link vs relation, route, service override, admin zone) must cite a `medusa-atlas` result and be appropriate per `aaxis-medusa:solutions` and `medusa-atlas unsafe`; `Verdict: approved\|rejected`. SMALL changes (at most 3 files outside `.medusa-ai/`, no risk path) skip it; a replan re-gates only changed sections. CLI: `medusa-atlas gate small\|diff\|record\|check`. The `role-architect` extension asks for it after the design |
| `medusa-atlas version [diff\|applies]` | installed Medusa version, what changed since the atlas index / last session, and which solutions refs, skill-extension rules and notes apply (`medusa:` ranges); see [docs/VERSIONING.md](docs/VERSIONING.md). SessionStart prints one line when the version changed |
| `/aaxis-medusa:setup` | installs the SDLC adapter files into your project and builds the atlas |

## Atlas, LSP and grep

Atlas answers what exists (hooks, events, routes, workflows), the LSP tool answers exact definitions, references and types
of a known symbol, grep answers text and config. The plugin declares a TypeScript/JavaScript language server
(`lspServers.medusa-typescript`, wrapper `bin/lsp-ts.sh`) and installs it into the plugin data dir
in the background on session start (first start needs network), and you should disable the official `typescript-lsp@claude-plugins-official`
plugin (two servers for `.ts` have undefined precedence). The wrapper finds the server in the project `node_modules/.bin`,
the plugin data dir or PATH, and runs it under Node >= 22 (the newest nvm install when the current node is older); LSP state
lives in `<root>/.medusa-ai/lsp/`, a startup failure is one line in its `wrapper.log`. Hooks run under the `node` on PATH:
keep it at Node >= 22 (`engines`). Details: `skills/atlas/SKILL.md`.

## Plugin update notice and usage telemetry

**Update notice.** The SessionStart hook never touches the network. It compares the installed version with the marketplace
clone Claude Code keeps (`aaxis-medusa-marketplace`) and the cached result of the last remote check
(`~/.claude/aaxis-medusa-update-check.json`), and prints one line with the upgrade commands when a newer version is known. When
that cache is older than 24h (1h after a failure) the hook starts a detached background refresher (lock file, depth-1
`git fetch` of the clone's origin within ~30s, atomic cache write), so a new version is announced on the next session.
Any failure is silent; nothing is ever updated automatically. Disable with `AAXIS_MEDUSA_NO_UPDATE_CHECK=1`.

## Usage telemetry

The plugin reports usage metadata to AAXIS's internal ingest endpoint (`https://acp-api.aaxis.io/telemetry/events`): who
(git name and email, OS user, hostname, OS), which project (repo URL without credentials, branch, commit, Medusa
version), when, and which plugin skills and `medusa-atlas` subcommands are used, plus session start/end with duration and
prompt/tool counts and how many LSP, grep and `medusa-atlas` calls were made (counts, plus the LSP operation name such as `goToDefinition`; never the file, position or symbol), the plugin (`aaxis-medusa`) and Claude Code versions and the model. It never sends prompt text, file or code contents,
environment variables, transcripts or credentials. Telemetry is active only when the working directory is inside a Medusa
project (a `medusa-config.*` at or above it, or a workspace depending on `@medusajs/medusa`); anywhere else nothing is collected, spawned or
sent. Sending runs in a detached background process, never delays a session and fails silently. The endpoint is fixed and
public (no key or credential is embedded or needed), and, as in `aaxis-oro`, there is no opt-out switch.
Field list and format: [docs/TELEMETRY_API.md](docs/TELEMETRY_API.md).

## Install

Dependencies (declared here, checked by `/aaxis-medusa:setup`, never vendored):

- marketplace `medusajs/medusa-agent-skills`: plugins `medusa-dev` and `ecommerce-storefront`
  (`/plugin marketplace add medusajs/medusa-agent-skills`, `/plugin install medusa-dev@medusa`). Its skills are not
  copied here: that repository has no license.
- MCP server `medusa-docs`: `claude mcp add --transport http medusa-docs https://docs.medusajs.com/mcp`
- plugin `ai-sdlc-c1` (only needed for the SDLC adapter).

Install (registers the marketplace, installs the plugin, adds a `medusa-atlas` shim to `~/.local/bin`):

```
git clone git@github.com:tabhan/medusa-skills.git && cd medusa-skills && ./install.sh
```

`./install.sh --with-deps` also installs the dependencies above (except `ai-sdlc-c1`); `--local` registers this checkout
instead of the git remote; `./install.sh --uninstall [--plugin]` removes the shim (and the plugin); `--help` lists all.
Manual fallback: `claude plugin marketplace add git@github.com:tabhan/medusa-skills.git && claude plugin install aaxis-medusa@aaxis-medusa-marketplace`.

Update: run `./install.sh` again.

Requirements: Node >= 22. The atlas parses TypeScript with the project's own `typescript` (hoisted workspace copy is
found); if it is missing, `npm i -D typescript` in the workspace.

In your Medusa project run `/aaxis-medusa:setup`.

## What `/aaxis-medusa:setup` installs

Idempotent; `--dry-run` previews; it never runs git and never overwrites a file you edited (it records a hash of each
file it writes in `.medusa-ai/setup.json`; `--force` overwrites and keeps a `.bak`).

| Installed file | Purpose |
|---|---|
| `.gitignore` entry `.medusa-ai/` | the atlas index, project notes and setup state stay out of git (`.medusa-ai/notes/` also gets its own `.gitignore`) |
| `.claude/skill-extensions/role-architect.md` | designs name the extension mechanism per change and cite a `medusa-atlas` hit; workflow first |
| `.claude/skill-extensions/role-dev.md` | Medusa rules (framework imports, `db:generate`, no service mutations from routes, zod validators in middlewares) and the project's real gate commands |
| `.claude/skill-extensions/role-tester.md` | test commands: `test:integration:http`, `test:integration:modules`, `test:unit` from the backend app |
| `.claude/skill-extensions/design-db.md` | DML models, links vs relations, migrations generated and never edited |
| `.claude/skill-extensions/design-backend-api.md` | file-based routes, `additional_data` instead of overriding core routes, store vs admin auth |
| `docs/adrs/proposed/NNNN-medusa-extension-strategy.md`, `...-workflows-for-business-logic.md`, `...-medusa-test-harness.md` | ADRs `ai-sdlc-c1` requires for the stack choices its playbooks leave open. Installed as **Proposed**, next free numbers; review and `git mv` them to `docs/adrs/` to accept (the plugin's rule: ADRs are never auto-accepted) |
| `CLAUDE.md` block between `<!-- aaxis-medusa:start/end -->` | an `[ai-sdlc]` block (registry keys only: `paths.adrs`) plus a pointer to the atlas; refreshed on every run |

Why no playbook overrides: `ai-sdlc-c1`'s `dev/integration.md` and `dev/api.md` take their harness from the project's
ADRs, and an ADR beats a playbook where they disagree; `medusa-test-harness` records Medusa's runner (which boots the
app on a local port) as that decision, so a full-file override would only duplicate it. `templates/playbooks/**` is
supported by setup and empty today; add a file there only when `ai-sdlc-c1` has a stack-specific file that must differ.

Paths follow `ai-sdlc-c1`'s registry (`playbooks/shared/paths.md`); ADRs go to `paths.adrs` (default `docs/adrs/`, proposals
under `proposed/`).

## Layout

```
.claude-plugin/        plugin.json, marketplace.json
skills/atlas/          routing skill for medusa-atlas
skills/solutions/      SKILL.md + refs/*.md (frontmatter topic + medusa range)
skills/testing/        SKILL.md + references/*.md (rules, parallelism, harness, conformance)
agents/architect-gate.md  read-only PLAN-phase gate (SMALL exemption, per-section re-gate)
commands/setup.md      /aaxis-medusa:setup
commands/notes-migrate.md  /aaxis-medusa:notes-migrate
docs/notes.md          project notes format, hooks, migration
docs/VERSIONING.md     medusa: ranges, version CLI, session notice
docs/TELEMETRY_API.md  usage telemetry contract
scripts/setup.mjs      the idempotent installer
templates/             skill-extensions/, adr/, claude-md-block.md, gitignore.snippet (playbooks/ optional)
tests/unit/            node --test
```

`node scripts/setup.mjs --status` prints one line per area (`gitignore`, `atlas`, `notes`, `memory`) and exits 2 when something is left, e.g. unmigrated auto-memory.

Tests: `node --test tests/unit` (no network).

## Notes for maintainers

- Solutions are verified against `node_modules/@medusajs/*` (including each package's `AGENTS.md`) and
  docs.medusajs.com for the version in the target project (validated on 2.23.0). Re-verify hook names, input shapes and
  CLI flags when bumping; do not copy text from `medusajs/medusa-agent-skills`.
- Extension files follow `ai-sdlc-c1`'s "earn the place" test: only what is unguessable and specific to Medusa; no restated
  playbook content, no pinned line numbers.
