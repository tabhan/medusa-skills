---
topic: testing-rules
medusa: ">=2.0.0"
---
# Authoring rules for unit, integration and e2e tests

Mechanics (paths, flags, tag spellings) come from the project's testing doc or test-kit README when present.

## 1. Kinds and levels

| Kind | Meaning | Tag |
|---|---|---|
| Invariant | Holds under any valid configuration | `@conformance` |
| Configurable feature | One test per supported option value | `@pkg:<package>` |
| Default | The behaviour with no option set | `@defaults` |

| Level | Tool | Use for |
|---|---|---|
| Unit | node test runner or jest | Pure logic, validators, mappers |
| Integration | `medusaIntegrationTestRunner`, `getPayload` | Routes, workflows, hooks, collections |
| E2E | playwright-bdd | User-visible behaviour across apps |

Cover each fact at the cheapest level. Unit tests never count as acceptance coverage.
A platform change runs platform tests plus every project's conformance; a project change runs its own tests plus its
conformance.

## 2. Seeders: data without ambient state

- Data comes from `@seed:<name>` tags that run TypeScript seeders. They call the Medusa Admin API and the Payload REST
  API with the worker's session, so workflows, hooks and subscribers fire. No raw SQL, no module services.
- Natural keys are worker-scoped: the worker namespace turns `hero` into a key that embeds the worker index, so two
  workers never share a row.
- Seeders upsert: get by key, then update or recreate. A re-run never stacks rows.
- Purge own rows only, by key, idempotently. A truncating purge is allowed only with `@serial` and only for keyless
  test-only data.
- No ambient data. A scenario runs on the baseline plus its own seeds; needing more is a defect in the feature or in
  the baseline.
- Scenarios end with no leaked state. Storage state is per worker, browser contexts are per test.

## 3. Lists and empties

- Every list assertion filters on a key the scenario owns (title prefix, handle, tag). Never assert on an unfiltered
  list: other workers and the baseline put rows there.
- "Zero results" must be empty by construction: a keyword and a value the owned rows lack.
- This includes the empty state of a list screen (pages, media, products): open it with a filter or search on a key
  no row carries and assert the empty state there. Never require a whole collection to be empty, and never take an
  exclusive lock on a collection to make it so: every worker writes to collections, so the lock serializes the suite
  and still loses to any writer that forgot the shared lock. A "truly empty" variant of the screen (no rows at all)
  is a component or unit test, not an e2e scenario.
- Scoped operations only: no global delete, reindex or cache flush. Delete, reindex and revalidate by id or key.

## 4. Real trigger

Behaviour that rides events or ordering (publish, autosave, revalidate, subscribers, schedules) is tested through the
real trigger: the button, the endpoint, the workflow. A seeded end state cannot catch a flush-order or lost-update bug.
Add one scenario that drives the real path even when seeders could shortcut the setup.

Scheduled work (cron, job queues, scheduled publish, sweeps) is never awaited on its clock. The test makes the work
due (schedule it a moment ahead, or set its due time through the API), then runs it through its own entry point: the
job-run endpoint, the `medusa exec` script, the scheduled job's handler, the command an external scheduler calls.
A ceiling sized to a cron interval is the symptom: the scenario waits a minute to prove nothing the entry point does not.

## 5. Locators, waits, timing

- Locators are `data-testid` and `data-*` state attributes from one central map. Never copy text, CSS classes or
  styles; copy changes and theming then cannot break tests.
- No `waitForTimeout`, no sleeps. Use web-first assertions and `expect.poll` with named ceilings (visible, settle,
  revalidate, job, schedule). No `timeout: <ms>` literals in steps.
- Wait for a state signal the product exposes (a `data-save-state="saved"` attribute), not for elapsed time.
- Retries stay at zero. A test that needs a retry is a bug to fix, not to hide.

## 6. Flip-probe rule (unit and integration)

Each test names the production condition it guards. Flip that condition (invert a guard, drop a key, remove a clause)
and the test must turn red. A test that stays green proves nothing; fix or delete it.

## 7. Process

- Scenario first, red for the right reason, then implement.
- Use `medusaIntegrationTestRunner` for backend routes and workflows, wait for subscribers and workflows before
  asserting, and assert through the API or `query.graph`.
- A new option, route, job, subscriber or block owes tests; see conformance.md for the matrix.

## 8. Tags

| Tag | Meaning |
|---|---|
| `@conformance` `@CONF-<AREA>-<NNN>` | Invariant with a stable id (waivers refer to it) |
| `@defaults` | Default behaviour |
| `@profile:<name>` | Runs only under that reference profile |
| `@requires:<capability>` | Reported as not applicable when absent, never as pass |
| `@seed:<name>` | Seeder to run before the scenario |
| `@lock:<name>` `@lock-shared:<name>` | Named exclusive or shared lock |
| `@serial` | Last resort; name the mechanism in a comment |
| `@slow` | Scheduled first |
| `@pkg:<package>` | Package under test, for affected-only runs |

## 9. Checklist

- Data from seeders, worker-scoped keys, upsert, own-rows purge.
- Every list filtered; empties by construction; no ambient data.
- Real trigger covered; scoped operations only.
- Structural locators; named timeouts; no sleeps; retries zero.
- Stable over three consecutive runs at the computed worker count and at one worker.
- The repo's full check is clean.
