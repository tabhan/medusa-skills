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

## Global derived state (a fourth class)

Signature: an assertion about a status that the platform derives from a global store (cache tag timestamps, a
revision counter, a "last changed" stamp) fails only in the full run, and the value is wrong rather than absent
(for example `invalidated` instead of `cached`). Any scenario on any worker that writes data stamping the same tag
flips it. Locks around every writer are a losing game: each run exposes the next writer.

Preferred fixes, in order:

1. Make the scenario own what it asserts: create its own entity or tag, and assert on that record, not on a status
   shared with other data.
2. Assert on the cause the product exposes (the recorded tags and their timestamps), not on an aggregate status.
3. Put the few features that depend on the global state behind one exclusive lock, and every writer of that state
   behind the matching shared lock (declared on the seeder, so a scenario cannot forget it).

Locking writers one at a time, discovered by failures, is the last resort.

## Debugging method

Concurrency failures are slow to reproduce, so spend effort on evidence before edits.

1. Reproduce at the smallest scale: rerun the failing feature alone, then with `--workers=1`, then with the full set.
   Passing alone and failing in the full run is a race, not a logic bug. Classify it with the three or four classes
   above before touching code.
2. Prefer data over theory: record what changed and when (a watcher on the shared store, timestamps in the trace,
   the actual HTTP response) and correlate with the scenario timeline to name the writer. Do not guess the writer.
3. Capture a trace for a failed run and compare with a passing one (`retain-on-failure-and-retries`, or retries on
   CI only with `trace: on-first-retry`). Use traces rather than videos or screenshots.
4. Change one thing per run. A full run is minutes; batch no unrelated edits, and write down which hypothesis each
   run tests.
5. Time-box. If two full runs of a lock-based fix still expose a new writer, stop adding locks and switch to the
   preferred fixes above (own the data, or assert on the cause).
6. Never mask: no retries, sleeps, `.first()`, skips or widened timeouts to make a race pass. A retry hides a real
   product bug when the cause is nondeterminism in production code.
7. Finish with the full parallel run (twice when the fix was a race), not only the debug subset.

Reserved retry strategies are for triage, not for green: if the runner offers isolated retries (a failed test reruns
alone after the others finish), use them only to classify a failure as parallel-only.

## Sources

- Playwright: Best Practices, Isolation, Parallelism (named locks, serial mode discouraged), Retries, Trace viewer.
  https://playwright.dev/docs/best-practices, https://playwright.dev/docs/test-parallel,
  https://playwright.dev/docs/test-retries
- Fowler, "Eradicating Non-Determinism in Tests": lack of isolation, async behaviour, remote services, time, resource
  leaks. https://www.martinfowler.com/articles/nonDeterminism.html
- Google Testing Blog, "Flaky Tests at Google and How We Mitigate Them" (2016) and "Test Flakiness: One of the Main
  Challenges of Automated Testing" (2020). https://testing.googleblog.com/2020/12/test-flakiness-one-of-main-challenges.html
- Luo et al., empirical study of flaky tests: async waits, concurrency and test-order dependency are the main
  categories; most order-dependent cases are fixed by cleaning shared state.
