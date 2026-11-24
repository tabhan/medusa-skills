# Project notes

Project knowledge that is not code (env facts, gotchas, decisions, recipes) lives in
`<project root>/.medusa-ai/notes/<slug>.md`, untracked and personal (the directory carries its own `.gitignore`,
and setup ignores `.medusa-ai/`). Atlas indexes it in the `notes` shard. Never put secrets (passwords, tokens,
cookies) in a note: the build skips notes that look like they hold one.

```
---
title: one line
kind: gotcha|decision|recipe
surface: always|anchored
anchors: [workflow:createProductsWorkflow, step:create-products, module:blog, route:POST /store/x, path:apps/backend/src/api/store/**]
updated: 2026-11-13
medusa: ">=2.10"
---
body
```

`updated` is optional (defaults to the file's mtime). `medusa` is an optional semver range (`>=2.10`, `^2.20`, `~2.23`,
`2.x`, `>=2.0 <2.30 || >=3`) checked against the installed `@medusajs/medusa` version recorded in the atlas manifest;
absent = applies to every version.

- `always`: no code anchor (env, servers, ops habits); meant for session start, newest first, capped at 40.
- `anchored`: surfaces next to atlas results for a matching entity, and (for `path:` anchors) when a covered file is read
  or edited. Path globs are relative to the project root: `**` crosses directories, `*` does not. Needs at least one anchor.
- Anchor types resolve against the atlas shards: `workflow` (export or id), `step`, `hook`, `module`, `service`, `model`,
  `link`, `route` (`GET /admin/x` or `/admin/x`), `middleware`, `event`, `subscriber`, `job`, `zone`; `path` resolves against
  the file tree. Matching ignores case, `-` and `_`.
- When every anchor of an anchored note is dead the note is demoted to `always` and flagged `possibly stale`.
- A note with a missing/invalid field, unknown kind/anchor type, bad `medusa:` range or a secret-like string is skipped
  with a build warning; `medusa-atlas notes --lint` lists them.
- A note whose `medusa:` range excludes the installed version (or any ranged note when the version is unknown) is
  inactive: not injected, not attached to queries, listed by `medusa-atlas notes` only with `--all`.

## Commands

`medusa-atlas notes [term...] [--always|--anchored|--lint] [--all] [--limit N] [--json]`: one line per note
(`slug  [kind/surface] title  (flags)  path`), exit 1 when nothing matches. Term words match slug, title, kind, anchors
and body. A stale or missing notes shard is reported on stderr; rebuild with `medusa-atlas build --shard notes`.
Every `medusa-atlas <shard> <term>` / `search` hit is followed by `    note: <slug> - <title>` for matching anchored notes
(each note once per output, max 5; `--json` adds `notes` to the hit).

## Hooks

- SessionStart: injects the always-tier notes (`- slug: title`, newest first, cap 40, body read on demand), a build hint when
  notes exist but the shard is missing (never auto-builds), and `run /aaxis-medusa:notes-migrate` while the project's
  auto-memory has unmigrated entries.
- PreToolUse `pretooluse_notes` (Read|Edit|Write|MultiEdit): titles of anchored notes whose `path:` glob covers the file
  (max 5, once per file per session).
- PreToolUse `pretooluse_memory` (Write|Edit|MultiEdit): denies writes into the project's own auto-memory directory
  (`~/.claude/projects/<project path with every non-alphanumeric run char replaced by "-">/memory/`) unless the content has
  `scope: global`. `AAXIS_MEDUSA_ENFORCE=0` (human-only) downgrades it to advice.

## Migration

`/aaxis-medusa:notes-migrate` + `medusa-atlas memory inventory|apply --plan FILE`: classify, confirm, write notes, back up
(`~/.claude/backups/memory-*.tgz`) and delete migrated memories, rewrite `MEMORY.md`, mark globals (`scope: global`),
rebuild the notes shard. Idempotent. `node scripts/setup.mjs --status` has a `memory` area.

## JS API (hooks)

`atlas/notes.mjs`: `load(outDir)`, `alwaysNotes(notes, version, cap)` -> `{shown, held}`, `anchoredForPath`, `anchoredForHit`,
`searchNotes`, `isActive`, `fingerprint(root)`, `readNotes(root)`, `attachNotes`. `atlas/memory.mjs`: `memoryDirs`,
`unmigrated`, `inventory`, `applyPlan`. Hooks stay quiet when the shard is missing (`load` returns `[]`).
