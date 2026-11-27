---
description: Set up or re-sync a Medusa v2 project for Claude (atlas index, SDLC adapter files, ADR templates, [ai-sdlc] block, dependency check)
allowed-tools: Bash, Read, AskUserQuestion
---

Set up this project. Idempotent; re-run any time. Never commit in the project; print git commands for the user instead.
Keep output terse.

1. Preview first: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.mjs" --project "$PWD" --dry-run --no-atlas` and read its
   summary. Symbols: `+` create, `~` update, `=` unchanged, `!` needs attention. Exit 1 means no Medusa project was found
   (`medusa-config.*` up the tree or in `apps/*`): say so and stop. When the dry run reports `0 change(s)` and no `!` lines
   except dependencies, say the project is already set up and skip to step 4.
2. Apply: run the same command without `--dry-run` (add `--no-deps` to skip the dependency section the second time).
   It does, in order: appends `.medusa-ai/` to `.gitignore`; copies `templates/skill-extensions/*` to
   `.claude/skill-extensions/` and `templates/playbooks/**` to `.claude/playbooks/**` (never overwrites a file you edited,
   or one it did not write; `--force` overwrites and saves `<file>.bak`); installs the ADR templates as **Proposed** under
   `<paths.adrs>/proposed/` (default `docs/adrs`, next free number, skipped when the slug already exists); inserts or
   refreshes the `[ai-sdlc]` block in CLAUDE.md between the `aaxis-medusa` markers; builds the atlas index with
   `medusa-atlas build` unless `--no-atlas`. Use `--force` only when the user asks to reset their copies to the templates.
3. Relay every `!` line: a kept file (explain it differs from the template, `--force` replaces it), a CLAUDE.md that
   already has its own `[ai-sdlc]` block (ask the user to merge `paths.adrs`), a `hooks` line (the project has `.githooks/` but git does not use it: ask with AskUserQuestion whether to run `git config core.hooksPath .githooks`, local config only, nothing committed), a failed atlas build (exit 3: tell the user
   to run `npm i -D typescript` in the workspace, then `medusa-atlas build`).
4. Dependencies (checked, never vendored): the `medusa-dev` and `ecommerce-storefront` plugins from the
   `medusajs/medusa-agent-skills` marketplace, the `medusa-docs` MCP server, and the `ai-sdlc-c1` plugin. For each missing
   one, print the install command the script gave and ask with AskUserQuestion whether to run it. For the MCP server that is
   `claude mcp add --transport http medusa-docs https://docs.medusajs.com/mcp`; plugin installs are slash commands the user
   must type (`/plugin marketplace add medusajs/medusa-agent-skills`, `/plugin install medusa-dev@medusa`), so print them
   and do not run them. Detection is best effort; trust the user over it.
5. Print, do not run: `git add` for the installed files, and `git mv docs/adrs/proposed/<n>-<slug>.md docs/adrs/` once the
   user has reviewed and accepted each Proposed ADR (they are never auto-accepted). If the atlas build was skipped or
   failed, print `medusa-atlas build`.
6. Finish with at most 10 lines: what changed, what still needs the user.
