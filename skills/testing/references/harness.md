---
topic: testing-harness
medusa: ">=2.0.0"
---
# Isolated e2e environment and harness shape

Which document owns which mechanics: when the project has `platform/docs/testing.md` or a test-kit README, flags,
targets, variables and paths are quoted from there. This file holds the structure and the safety reasoning.

| Document | Owns |
|---|---|
| Project testing doc (rulebook) | Rules, tags, test kinds, gate, checklist |
| Test-kit README | Fixtures, seeders, config helper, reporters, runner flags |
| E2e environment docs / scripts | Compose project, guard, baseline, reset, make targets |
| This skill | Judgment calls and the shape of the harness |

Configuration over code applies to the whole harness: `aaxis-medusa:solutions` `refs/config-driven-design.md`.

## e2e is a mode

- e2e is an ordinary mode selected by configuration (an env overlay file): same source, same compose file and
  service definitions, same URLs and ports as dev and prod, apps built and started by the same recipes. No e2e
  compose file, port plan, proxy container or start code of its own; code never branches on the mode.
- Which apps run (the platform's reference apps or a project's apps) is a config switch in the env files.

## Isolation

- Isolation is a separate container set: the e2e overlay sets another compose project name (from config, e.g. a
  prefix such as `e2e-<project>`), so e2e has its own Postgres, Redis, bucket emulator, search, volumes and network.
  Container and volume names derive only from the project name.
- Data names are the dev ones in every mode: database names, Redis db and key prefix, bucket, index prefix. Isolation
  is by container set, not by renaming. Preferred over renamed databases in a shared container: no per-mode name
  logic, purge per mode can never reach the other mode's data, and the guard compares no names.
- Consequence: modes never run together (shared ports and URLs). dev, prod and e2e claim one run mode; another mode
  running is refused with the command that stops it. A project may give e2e its own ports and domains to run both
  at once; possible, not recommended.

## Configuration

- Three env files only, no `.dist` copies: `.env` (committed, grouped and commented, documents every variable and its
  type), `.env.local` (git-ignored, per machine) and `.env.e2e` (git-ignored, the e2e overlay). The overlay holds only
  what makes the stack a second one: the compose project name, the app set, mode switches and keys the baseline
  issues; no port, no data name. It is written by the setup step (`make up ENV=only MODE=e2e`), never typed by hand.
- One schema defines every variable with prefix validators; loading fails fast with a single message listing every
  problem. No default carries a real host, port or credential.
- Derived URLs are computed from the validated values, never typed twice.

## Guard

A guard script runs before every start, reset, baseline and test run, and prints a guard token that the Playwright
config requires. Since data names are shared, it checks only the container set: no other mode is running, the
configured compose project is the e2e one (its configured prefix), and the containers on the service ports belong to
that project. For conformance runs it also audits the effective environment of the apps actually started.

| Exit | Meaning |
|---|---|
| 0 | Safe |
| 1 | Configuration invalid or missing |
| 3 | Guard refused: another mode runs, the project is not the e2e one, or a foreign container holds a port; nothing runs |

## Stop and purge

- Every command acts on the current mode's compose project only; compose commands always pass the project flag.
- `down` stops (keeps containers and data). Purge (`down` with a purge flag) removes only that project's volumes;
  purging the dev project's data requires explicit confirmation. A purge of e2e never touches dev volumes, and back.
- Never delete by wildcard; destructive commands act on exact names from the configuration.

## Baseline and reset

- Baseline = minimal data every scenario may assume: admin and editor users per worker, a region, a sales channel and
  publishable key, a few categories (one empty), a few products, the CMS schema and its service user.
- Baseline key = hash of lockfile, migrations, schema sources, baseline scripts and the active profile. A matching
  key reuses the template database; a mismatch rebuilds it.
- Baseline key also covers the search package: an index keeps the analyzers (stop words, stemmer) of the time it was
  created and the engine never recreates an existing index, so building a baseline deletes the e2e search indexes and
  synonym sets by exact name; otherwise a reused volume fails the language scenarios while a purged one passes.
- Reset recreates each database from the template (file-level copy, seconds), flushes the e2e Redis, empties the e2e
  bucket and indexes: all inside the e2e container set. Per-scenario cleanup is the seeders' own-rows purge, not a reset.
- Login happens once per worker in global setup and is saved as storage state; tests never log in through the UI
  except in the scenarios about login.

## Running

- Run through the project's make verbs (`make test SUITE=e2e` or `SUITE=conformance`, options such as `TAG`, `WORKERS`
  on the command line; the names are the project docs' to state). Never pipe a run into head or tail (it hides exit codes and truncates
  traces). Never run Playwright directly without the guard token.
- Debug loop: one worker, stop on first failure, skip passed features through the saved debug state, then a full
  non-debug run to finish.
- Affected-only: map changed packages to `@pkg:<package>` tags (turbo graph) for fast loops; the full suite remains
  the gate.
- Reports: HTML, JSON, JUnit, a timings file for longest-first scheduling, and per-failure error-context files to feed
  a fix prompt. Run state (pids, logs, auth, locks, results) stays in a git-ignored directory; timing history lives in
  the user cache directory, not the checkout.

## Integration tests

- `medusaIntegrationTestRunner` with `cwd` set to the reference backend, `dbName` of the form
  `e2e_int_<package>_<JEST_WORKER_ID>`, DB host, port and credentials from the e2e chain (the e2e
  Postgres, the dev port), and `jest.setTimeout`
  set generously. Wait for subscribers and workflows before asserting.
- Payload-level tests use `getPayload` against a throwaway `e2e_int_cms_<pid>` database that the test helper creates
  and drops on the e2e Postgres. The `e2e_int_` prefix still applies: it marks
  throwaway databases that the helper may create and drop (asserted before use), apart from the app databases.
- Unit tests need no environment and never touch it.
