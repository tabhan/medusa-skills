---
description: Migrate this project's Claude auto-memory into .medusa-ai/notes (classify, confirm, apply)
allowed-tools: Bash, Read
---

Migrate the project auto-memory to atlas notes. Mechanics: `docs/notes.md` (format) and `medusa-atlas memory` (inventory | apply).

1. Run `medusa-atlas memory inventory`. It prints `nothing to migrate` when done (say so and stop), else a short summary and the path of `inventory.md` (full table). Read that table in chunks as you classify.
2. Classify every row (read a file only when the line is not enough):
   - `global`: cross-project personal preference or habit (applies in any project). Kept in place, marked `scope: global`.
   - `always`: project fact with no code anchor (env, servers, ops habit): note with `surface: always`.
   - `anchored`: tied to a workflow, step, module, route, event, subscriber, link or path: note with `surface: anchored` and `anchors` (`workflow:<export or id>`, `step:`, `hook:`, `module:`, `service:`, `model:`, `link:`, `route:` (`GET /store/x` or `/store/x`), `middleware:`, `event:`, `subscriber:`, `job:`, `zone:`, `path:<glob>`). Check an anchor resolves with `medusa-atlas <shard> <term>`.
   - `stale`: obsolete, or already covered by an aaxis-medusa skill or rule: delete (check `medusa-atlas notes` and the skills before claiming covered).
   Prefer `anchored` over `always` whenever a real anchor exists; the always tier is capped at 40. Add `"medusa": ">=2.10"` (a semver range) only when the fact holds for some Medusa versions.
3. Present ONE table: file | class | slug/anchors (notes) | reason. Wait for the user's confirmation or edits. No writes before it.
4. Build the plan JSON in the scratchpad: `{"items":[{"file","action":"note|delete|global","slug","title","kind":"gotcha|decision|recipe","surface","anchors":[],"medusa","body","suggest"}]}`.
   - Body: the fact in a few lines, English, no secrets (passwords, tokens, cookies, session ids): redact them; apply skips any note that looks like it holds one.
   - `suggest`: only when the item generalizes beyond this project; it is reported, never applied to the plugin.
5. Run `medusa-atlas memory apply --plan <file>`. It writes the notes, backs up and deletes migrated memories, drops their MEMORY.md index lines, marks globals and rebuilds the notes shard. Report its output (at most 15 lines) and any `suggest:` lines.

Idempotent: re-running reports `nothing to migrate`. Never edit or delete files in the memory dir by hand (a hook blocks writes there unless the content is `scope: global`).
