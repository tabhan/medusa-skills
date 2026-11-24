# aaxis-medusa

Claude Code plugin for Medusa v2 projects: an extension-point index ("atlas"), guard hooks, task-indexed solution
knowledge, and an adapter that plugs Medusa into the stack-agnostic SDLC plugin `ai-sdlc-c1`. Design and rationale:
[docs/design.md](docs/design.md).

## What you get

| Part | What it does |
|---|---|
| `medusa-atlas` CLI + `atlas` skill | `medusa-atlas hook product`, `event product.created`, `route "POST /admin/products"`, `zone ...`, `link ...`, `srcloc ...`: where each workflow, step, hook, event, route, link, zone lives in `node_modules/@medusajs/*` and in your `src/`, with file:line (original `.ts` line and a GitHub permalink for vendor code) |
| Hooks | route Claude to the atlas and the official Medusa skills before it edits extension-point files; guard destructive database and migration commands |
| `solutions` skill | decision guides verified against Medusa 2.23: extending core flows (hook vs new workflow vs subscriber), links vs relations, importing an external catalog, compensation, integration tests |
| Project notes | `<project>/.medusa-ai/notes/<slug>.md` (untracked): gotchas, decisions, recipes anchored to workflows, steps, modules, routes, events, subscribers, links or path globs. `medusa-atlas notes`, shown next to atlas hits (`    note: <slug> - <title>`) and injected at session start; see [docs/notes.md](docs/notes.md) |
| `/aaxis-medusa:notes-migrate` | moves project knowledge out of Claude's auto-memory into notes (classify, confirm, apply); a hook then blocks new project memories |
| `/aaxis-medusa:setup` | installs the SDLC adapter files into your project and builds the atlas |

## Install

Dependencies (declared here, checked by `/aaxis-medusa:setup`, never vendored):

- marketplace `medusajs/medusa-agent-skills`: plugins `medusa-dev` and `ecommerce-storefront`
  (`/plugin marketplace add medusajs/medusa-agent-skills`, `/plugin install medusa-dev@medusa`). Its skills are not
  copied here: that repository has no license.
- MCP server `medusa-docs`: `claude mcp add --transport http medusa-docs https://docs.medusajs.com/mcp`
- plugin `ai-sdlc-c1` (only needed for the SDLC adapter).

Then, from a local checkout:

```
claude plugin marketplace add /path/to/medusa-skills
claude plugin install aaxis-medusa@aaxis-medusa-marketplace
```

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
skills/solutions/      SKILL.md + refs/*.md
commands/setup.md      /aaxis-medusa:setup
commands/notes-migrate.md  /aaxis-medusa:notes-migrate
docs/notes.md          project notes format, hooks, migration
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
