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

## Isolation

- Own compose project whose name must start with `e2e-`; no fixed container names; every published port from env;
  named volumes scoped to the project. It contains Postgres, Redis, S3-compatible storage, an edge proxy, and an
  optional search service.
- Own Postgres databases (one per app, `e2e_*`), created from a baseline template and restored by a fast reset.
- Own Redis database number or key prefix (`e2e:`), own bucket (`e2e-*`), own search index prefix (`e2e_`).
- Applications under test run from the repo with env pointing at those resources; nothing is shared with the dev stack.

## Configuration

- Values live in `.env.e2e` (git-ignored). `.env.e2e.dist` is committed with placeholders and documents every variable.
- One schema defines every variable with prefix validators; loading fails fast with a single message listing every
  problem. No default carries a real host, port or credential.
- Derived URLs are computed from the validated values, never typed twice.

## Guard

A guard script runs before every start, reset, baseline and test run, and prints a guard token that the Playwright
config requires. It checks that each connection (Postgres hosts and database names, Redis db or prefix, bucket,
search prefix, compose project, ports not owned by the dev stack) targets an e2e-prefixed resource, and, for
conformance runs, audits the effective environment of the apps actually started.

| Exit | Meaning |
|---|---|
| 0 | Safe |
| 1 | Configuration invalid or missing |
| 3 | Guard refused: something targets a non-e2e resource; nothing runs |

Destructive commands (drop, reset, volume removal) take names from the env file, verify the prefix again and act on
exact names. Compose commands always pass the project flag.

## Baseline and reset

- Baseline = minimal data every scenario may assume: admin and editor users per worker, a region, a sales channel and
  publishable key, a few categories (one empty), a few products, the CMS schema and its service user.
- Baseline key = hash of lockfile, migrations, schema sources, baseline scripts and the active profile. A matching
  key reuses the template database; a mismatch rebuilds it.
- Reset recreates each database from the template (file-level copy, seconds), flushes only the e2e Redis scope, empties
  only the e2e bucket and index prefix. Per-scenario cleanup is the seeders' own-rows purge, not a reset.
- Login happens once per worker in global setup and is saved as storage state; tests never log in through the UI
  except in the scenarios about login.

## Running

- Run through the project's make targets. Never pipe a run into head or tail (it hides exit codes and truncates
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
  `e2e_int_<package>_<JEST_WORKER_ID>`, DB host, port and credentials read from the e2e env file, and `jest.setTimeout`
  set generously. Wait for subscribers and workflows before asserting.
- Payload-level tests use `getPayload` against a throwaway `e2e_int_cms_<pid>` database that the test helper creates
  and drops on the e2e Postgres. The name prefix is what lets the guard accept it.
- Unit tests need no environment and never touch it.
