# Medusa version awareness

Guidance in this plugin can be scoped to Medusa versions. This file is the mechanics reference (grammar, detection,
CLI); skills only say *when* to consult it. Implementation: `atlas/versioning.mjs`, `atlas/cli-version.mjs`.

## Range grammar (`medusa:`)

The same grammar as project-note `medusa:` ranges (`atlas/semver.mjs`), compared at `major.minor.patch`:

| Form | Meaning |
|---|---|
| `>=2.21`, `>2.20.1`, `<=2.23`, `<3`, `2.23.0`, `=2.23.0` | comparators (partial versions widen: `2.21` = `>=2.21.0 <2.22.0`) |
| `>=2.0.0 <2.21` or `>=2.0.0, <2.21` | AND (space or comma) |
| `^2.10` | `>=2.10.0 <3.0.0` |
| `~2.21.1` | `>=2.21.1 <2.22.0` |
| `2.21.x`, `2.*` | wildcard ranges |
| `a \|\| b` | OR (in a table cell write `\|\|` escaped, or use a second row) |

A unit with no `medusa:` applies as `medusa: ">=2.0.0"` (the default range: everything shipped today applies to every
Medusa v2).

## Detection

`medusa-atlas version [--project P] [--json]` reads the installed `@medusajs/medusa` from `node_modules` (hoisting
aware, from the backend then the workspace root), falling back to `@medusajs/framework`. If both exist and disagree on
major.minor a warning is printed. Exit 0 known, 4 unknown (nothing installed: run `npm install`), 3 not a Medusa
project. `--json` also returns `index_version` (the version the atlas index was built with, `manifest.json`) and
`last_session_version` (the marker below).

## Units

| Unit | Where the range is written |
|---|---|
| file | markdown frontmatter `medusa: ">=2.21"` (and optional `topic: some-id`) |
| section | `<!-- medusa: ">=2.21" topic: some-id -->` ... `<!-- /medusa -->` |
| table row | a column headed `Medusa` (blank = default); optional `Topic` column |
| note | `.medusa-ai/notes/<slug>.md` frontmatter `medusa:` (see `docs/notes.md`; same semantics, evaluated by `notes`) |

Every file in `skills/solutions/refs/` carries `topic:` (its file name) and `medusa:` frontmatter. Skill-extension
rules (`templates/skill-extensions/*.md`, installed to `.claude/skill-extensions/`) take sections and rows, not
frontmatter, so the installed file stays plain markdown. Files under `docs/`, `tests/`, `fixtures/` and
`node_modules/` are never scanned.

## CLI

```bash
medusa-atlas version                                   # 2.23.0
medusa-atlas version diff                              # installed vs the last session (marker), else vs the atlas index
medusa-atlas version diff --since index                # installed vs the atlas index version
medusa-atlas version diff --from 2.10.0 --to 2.23.0    # units that activate/deactivate between two versions (no project needed)
medusa-atlas version applies                           # solutions refs, skill-extension rules (templates + the project's installed copies), notes
medusa-atlas version applies <path-or-topic>... [-v]   # 0 all apply, 1 some out of range (listed), 4 version unknown, 2 usage
medusa-atlas version applies --list-active <dir>       # files that apply, plus line spans of inactive sections/rows to skip
medusa-atlas version applies --list-inactive <dir>
```

Higher-version content is inactive on lower projects. Unknown version: only version-neutral content stays active
(no upper bound and no lower bound above 2.0.0, such as the default); everything version-specific is inactive and
listed, never applied. stderr says "Medusa version unknown; only version-neutral guidance is active,
version-specific guidance is inactive (advisory)". Notes follow their own rule: with an unknown version only notes
without a `medusa:` range are active.

## Session notice

SessionStart (startup|resume) compares the installed version with `<root>/.medusa-ai/version-announced.json` (written only
into an existing `.medusa-ai/`, never created by a hook; separate from the atlas manifest, which a rebuild refreshes).
First sight only records. When it changed, one line is added to the session context: the old and new version, how many
guidance units activate and deactivate, the `version diff` command, and, when the atlas index was built with another
version, the rebuild command.

## Authoring a version-specific variant

1. Give the existing guidance a `topic:` id (frontmatter, section marker or `Topic` column) if it has none.
2. Add the new variant as a new file or section with the same `topic:` and its own `medusa:` range.
3. Narrow the old variant's range so the two adjoin, e.g. `<2.21` and `>=2.21`.
4. Run `medusa-atlas version diff --from <old> --to <new>` to see what flips, and
   `medusa-atlas version applies <topic> -v` for the project at hand.
