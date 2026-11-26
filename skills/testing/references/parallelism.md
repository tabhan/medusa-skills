---
topic: testing-parallelism
medusa: ">=2.0.0"
---
# Parallel runs and shared-state flakiness

One app stack and shared e2e databases serve all workers. Isolation comes from the worker namespace (keys, users,
storage state), not from separate stacks. The exact worker formula, env variables and lane definitions are in the
project's testing doc; read them there.

## Workers

- Auto count: clamp 1 to 8 of the smaller of (cpus minus 2) / 2 and (ram in GB minus 6) / 1.5, floored.
- Override with the documented env variable and mark the source as user so the computed value does not win back.
- Debug runs force one worker, stop on the first failure and skip features that already passed. Always finish with a
  non-debug run: the reduced set hides parallel races.
- `fullyParallel` is off: scenarios inside a feature run in order, feature files run in parallel.
- Two lanes: a serial project runs first on one worker, then the parallel project. Longest-first scheduling uses stored
  timings.

## Locks

Use named locks instead of `@serial` for singletons: site globals, the home page, store settings, any one-row config.
A collection (pages, media, products, customers) is never a singleton: isolate it with owned keys and filtered
assertions (rules.md 3), not a lock.
`@lock:<name>` is exclusive, `@lock-shared:<name>` shared with other readers. Locks are taken in sorted name order
(no deadlocks) and a dead holder is detected and released. A lock serializes only the features that name it; everything
else stays parallel.

## The three failure classes

### 1. Shared-state race (passes alone, fails in the full run)

Signature: green under a grep, the serial lane or debug mode; red in the full parallel run, and the data is simply
absent at read time: a public page answers not-found, an admin list shows zero rows, a value created mid-scenario is
gone. Cause: feature B on another worker purges, re-seeds (delete then insert) or revalidates the row feature A is
reading. Diagnose: rerun alone; if it passes, it is a race. Read the actual HTTP response in the trace to confirm the
data was absent rather than mislocated. Do not add sleeps or extra cleanup.

### 2. Eventual consistency (revalidation, image variants, search)

A product or page change reaches the storefront only after revalidation; media size variants appear after the
uploader finishes; a search index applies writes on its next refresh. A single read after the write is flaky under
load. Poll with `expect.poll` or a reload loop up to the named ceiling (revalidate, settle, job) and assert the final
state. Assert absence the same way. Never `waitForTimeout` once and hope.

### 3. Shared cookie jar

Per-test browser contexts seeded from the worker's storage state are isolated. Attaching to one real browser shares a
single jar between workers and the developer session, so a login or `clearCookies` anywhere bleeds everywhere. Run
isolated contexts for parallel runs; use the attached browser only for one-worker debugging. Never scatter
`clearCookies` or anonymous steps into parallel features; make an anonymous visitor a fresh context instead. Preview
or draft mode cookies must be dropped by closing the context, not by clearing the shared jar.

## Fix order

1. Key-scope and upsert the seed (worker-scoped natural key, reloadable without a purge).
2. Idempotent own-rows purge by key; never a table sweep.
3. Simulate with `page.route` or an init script when the test is about what the page renders for a global state.
   Keep one real write-path assertion at a cheaper level.
4. A named lock for a genuine singleton.
5. `@serial` last, naming the exact mechanism that needs it (quote the call), never copied from a neighbour.

## Shared-seed hazard

Before adding a purge hook to one feature, grep every feature that uses the same seed. Seeders cache what they loaded
per worker; purging shared rows without invalidating that cache makes the next feature believe the rows still exist.
Rely on upsert, or confirm the seed is exclusive to one feature.
