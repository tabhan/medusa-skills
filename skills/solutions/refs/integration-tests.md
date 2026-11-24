---
topic: integration-tests
medusa: ">=2.0.0"
---
# Integration tests: medusaIntegrationTestRunner and moduleIntegrationTestRunner

Verified against `@medusajs/test-utils` AGENTS.md (2.23), the DTC starter's `apps/backend/package.json` and
`jest.config.js`, and https://docs.medusajs.com/learn/debugging-and-testing/testing-tools/integration-tests.md.

## When

Any new route, workflow, hook, subscriber, link or module needs a test that boots Medusa against a real Postgres.

## Decision

| What you test | Runner / layer | Location (starter layout) | Script |
|---|---|---|---|
| Route, workflow, hook, link, subscriber end to end | `medusaIntegrationTestRunner` | `integration-tests/http/*.spec.ts` | `test:integration:http` |
| One custom module's service and models | `moduleIntegrationTestRunner` | `src/modules/<m>/__tests__/*.ts` | `test:integration:modules` |
| Pure function / step helper | plain jest | `src/**/__tests__/*.unit.spec.ts` | `test:unit` |

The scripts select tests through `TEST_TYPE` in `jest.config.js`, so run them through the package script, passing a
path or `-t` after `--`, for example `npm run test:integration:http -- integration-tests/http/brand.spec.ts`. Run from
`apps/backend` (the backend has no plain `test` script; the root runs nothing). Use the project's package manager.

## Recipe

```ts
// integration-tests/http/brand.spec.ts
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"

jest.setTimeout(60 * 1000)

medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    describe("POST /admin/brands", () => {
      it("api_AC_1_creates_a_brand", async () => {
        const res = await api.post("/admin/brands", { name: "Acme" } /*, { headers } */)
        expect(res.status).toEqual(200)
      })
    })
  },
})
```

- Needs Postgres reachable via `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD` (defaults `localhost`, `5432`,
  `postgres`, empty). Each suite file gets its own throwaway database (`medusa-<id>-integration-<worker>`).
- Test isolation: the runner snapshots the DB into a template before the first test and restores it before each
  later one, so tests do not leak data into each other. Seed inside the test or a `beforeEach`, not once at file level.
- Authentication: `/admin/*` needs an admin credential and `/store/*` needs `x-publishable-api-key`; the runner does
  not add either. Create the admin user and token in a shared helper as in the docs' API-routes example, and a
  publishable key for store routes.
- Container access: `getContainer().resolve(Modules.X)`; run workflows directly with `wf(getContainer()).run({ input })`
  to test logic below HTTP. After actions that trigger workflows asynchronously, `utils.waitWorkflowExecutions()`.
- Subscribers: `TestEventUtils.waitSubscribersExecution(eventName, eventBus)`; create the promise **before** the action.
  It needs the local event bus (which the full-app runner uses).
- Module runner: `moduleIntegrationTestRunner<Service>({ moduleName, moduleModels, resolve: "./src/modules/<m>", testSuite })`;
  its event bus is a no-op mock, so events are not delivered there.
- Big numbers: compare order/cart totals with `normalizeBigNumbers`.
- Name tests per ai-sdlc-c1 convention when the project uses it: `api_AC_<n>_*` (HTTP contract), `int_AC_<n>_*`
  (module or workflow against the DB).

## Gotchas

- `jest.setTimeout(60 * 1000)` in every file or first boots time out.
- The runner forces the test database URL and sets `admin.disable: true`; do not assert admin UI behaviour here.
- `integration-tests/setup.js` clears MikroORM `MetadataStorage` (`setupFiles`); keep it, or models from earlier
  files leak into later ones.
- Add `preset: "@medusajs/test-utils"` to `jest.config.js` if ESM-only dependencies fail to load; keep the project's
  own `transform` (swc). The starter's config runs with `NODE_OPTIONS=--experimental-vm-modules` and `--runInBand`;
  keep both.
- A test that passes only when run alone usually depends on data from another test: the snapshot restore makes that a
  bug in the test.
- Hooks run in tests too: assert a hook's effect by calling the real route, and also the path without
  `additional_data`.

## Atlas queries

`medusa-atlas route "<METHOD> <path>"` (what you are calling, and its validators via `middleware <matcher>`) ·
`medusa-atlas event <name>` · `medusa-atlas workflow <name>`

## Official pointers

`medusa-dev:building-with-medusa`; `node_modules/@medusajs/test-utils/AGENTS.md`; docs: testing-tools.md,
testing-tools/integration-tests.md, `.../integration-tests/api-routes.md`, `.../workflows.md`,
`.../modules-tests.md`, `resources/test-tools-reference.md`.
