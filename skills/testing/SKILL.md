---
name: testing
description: >-
  Testing rules for Medusa + Payload + Next platforms. USE WHENEVER writing, reviewing or running unit, integration or
  e2e tests: playwright-bdd features, steps and seeders (@seed tags), conformance scenarios and project waivers, the
  e2e as a config-selected mode (own compose project = own container set, same data names, mode guard), medusaIntegrationTestRunner naming, and
  flaky or parallel-only failures (shared state, eventual consistency, shared cookies), and the review and
  verification budget (review rounds, verifiers, e2e environments, model choice).
---

# testing

Tests are part of the platform. They run on a minimal reference host with no project code or data, and change only
when platform behaviour changes. Three kinds: invariants (`@conformance`, hold under any valid configuration),
configurable features (one test per supported option value), defaults (`@defaults`). Backend-only Medusa test commands
live in `aaxis-medusa:solutions` (`refs/integration-tests.md`); this skill covers the browser layer, isolation and
conformance.

**Pointer rule.** When the project has `platform/docs/testing.md` or a test-kit README, every mechanic (make targets,
env variables, flags, guard checks, tag grammar, file paths) is quoted from there, never from memory. These references
hold the judgment calls and the shape of the harness; the project docs own the exact values. If neither exists, derive
the mechanics from the project's own config and apply only the authoring rules.

## Decide

| Question | Answer | Reference |
|---|---|---|
| Which level proves it? | Cheapest that proves it: unit (pure logic), integration (runner or `getPayload`), e2e only for user-visible cross-app behaviour; unit never counts as acceptance coverage | rules.md 1 |
| Where does test data come from? | `@seed:<name>` seeders over the Admin API / Payload REST with the worker's session; never SQL or module services | rules.md 2 |
| Re-runnable? | Worker-scoped natural key, upsert, purge own rows by key | rules.md 2 |
| List, "zero results" or empty-state assertion? | Filter on a key the scenario owns; empty by construction; never a whole-collection empty, never a collection lock | rules.md 3 |
| Bug rides events or ordering? | Drive the real trigger (publish, autosave, revalidate), not a seeded end state | rules.md 4 |
| Scheduled job, cron or queue? | Make it due, then run its entry point (run endpoint, exec script, job handler); never wait for the clock | rules.md 4 |
| Locator or wait? | `data-testid` / `data-*` state; web-first assertions, `expect.poll`, named ceilings; no sleeps | rules.md 5 |
| Unit or integration test quality? | Name the guarded production condition; flipping it must turn the test red | rules.md 6 |
| Passes alone, fails in the full run? | Shared-state race: key-scope, upsert, own-rows purge, simulate, named lock, `@serial` last | parallelism.md |
| Image variants, revalidation or search not there yet? | Eventual consistency: poll with a named ceiling, never sleep once | parallelism.md |
| Status derived from a global store (tag stamps, counters) wrong only in the full run? | Own the data or assert on the cause; one exclusive lock; time-box lock hunting | parallelism.md |
| How to debug a parallel-only failure? | Smallest scale first, evidence of the writer, one change per run, never mask | parallelism.md |
| How many workers, debug run? | Computed from cpus and ram, overridable; debug forces 1 | parallelism.md |
| Where do tests run? | e2e mode: own compose project (container set), same data names, ports, URLs as dev; never with another mode | harness.md |
| Stop or purge? | `down` stops the current mode only; purge only its volumes; dev purge needs confirmation | harness.md |
| Integration test database? | `e2e_int_*` throwaway name on the e2e Postgres | harness.md |
| Config option added or changed? | Coverage matrix rows and a test per supported value | conformance.md |
| Invariant vs option vs default? | Read capabilities, never hard-code a default; green under every profile | conformance.md |
| Project must skip a conformance scenario? | Waiver with id, reason, owner, expiry in `conformance.yml` | conformance.md |

## Budget

Reviews, verifiers and e2e environments cost wall time and tokens; spend them where they change the outcome.

- One review per change. After its fixes, the orchestrator reads the fix diff itself and merges; a second reviewer
  round only when the fix deletes data or touches security, and then one narrow re-check at most.
- One verifier per deploy, not per branch: batch the branches, deploy once, verify the running stack once.
- One e2e environment per host at a time unless the user asks for more. Run the changed spec file first; the full
  suite once, at merge.
- Sonnet for review and verification; Opus only for design, data deletion or security.
- Before a long or token-heavy step (e2e bring-up, image build, a wave of agents), say so and offer the lighter option.

## Never

- Run tests against the dev container set, or start e2e while another mode runs.
- Rename databases, Redis prefixes, buckets or index prefixes per mode; isolate by compose project.
- Compose commands without the current mode's project flag, or delete by wildcard; purge dev data without
  explicit confirmation.
- Commit environment-specific values (hosts, ports, credentials). Machine values live in git-ignored env files;
  the committed `.env` holds placeholders; config fails fast listing every problem.
- Put project names, data or assets in platform tests.
- Assert on an unfiltered list or require a collection to be empty (pages, media, products), with or without a lock.
- Wait for a cron or scheduler tick; run the job's entry point instead.
- Rely on ambient data, fixed sleeps, `timeout: <ms>` literals, copied text, CSS classes or styles as locators.
- Truncate or delete without a key filter on shared databases; call a global reindex, cache flush or delete.
- Clear cookies to "reset" inside parallel features; use `@serial` before the cheaper fixes.
- Hard-code a default path, width, locale or slug in a conformance scenario.
- Import non-public entry points of platform packages from project code.

References (under `references/`): `rules.md`, `parallelism.md`, `harness.md`, `conformance.md`.
