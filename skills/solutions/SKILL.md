---
name: solutions
description: >-
  Task-indexed Medusa v2 solution knowledge that supplements the official medusa-dev skills and docs. Consult BEFORE
  designing or implementing: extending a core flow (workflow hook vs new workflow vs subscriber, additional_data);
  relating data across modules (defineLink vs in-module relations, read-only links, query.graph); importing an external
  catalog (products, categories, variants, prices, images; for example a scraped SFCC JSON) via medusa exec;
  workflow steps, compensation and constructor limits; integration tests (medusaIntegrationTestRunner); public URLs and
  handles (no prefixes, one shared URL space, Medusa's handle rule); core logic + configuration driven design (modes,
  environments, per-client variants as values, not code branches).
---

# solutions

Pick the task, open the reference, then check the installed package docs for mechanics the reference does not cover.
Cite the reference and the Medusa doc page in the design or plan. Run `medusa-atlas ...` first for "which hook / event /
route exists" (the atlas skill).

| Task | Reference (in `refs/`) |
|---|---|
| Change or react to what a core action does; store custom fields on a core create/update; `additional_data` | `extend-core-flow.md` |
| Relate a custom model to a core model or another module; link vs relation; read across modules; link table migrations | `links-vs-relations.md` |
| Load an external catalog (products, categories, variants, prices, images, stock) | `catalog-import.md` |
| Write a custom workflow or step; compensation; `transform` / `when`; why the constructor rejects `if` | `compensation.md` |
| Test a route, workflow, hook, link or module; test commands; DB isolation | `integration-tests.md` |
| Public URLs, handles of products, categories, collections and CMS pages, URL prefixes, country prefixes | `url-handles.md` |
| A requirement adds a mode, environment, variant, market or domain layout; mode/env/client checks in code; per-variant copies | `config-driven-design.md` |
| Write or run unit / integration / e2e tests, conformance | the `aaxis-medusa:testing` skill (`skills/testing/SKILL.md`); backend commands stay in `integration-tests.md` |

Each reference has the same sections: When, Decision, Recipe, Gotchas, Atlas queries, Official pointers.

## Source order for Medusa facts

1. `node_modules/@medusajs/<pkg>/AGENTS.md` for the installed API surface (it matches the installed version; find it with
   `find node_modules apps/*/node_modules -maxdepth 6 -path "*/@medusajs/*/AGENTS.md"`).
2. The official skills from `medusajs/medusa-agent-skills`, a dependency of this plugin that is never copied here:
   `medusa-dev:building-with-medusa` (backend), `medusa-dev:building-admin-dashboard-customizations` (admin),
   `medusa-dev:building-storefronts` / `ecommerce-storefront` (storefront), `db-generate`, `db-migrate`, `new-user`.
3. The `medusa-docs` MCP server (https://docs.medusajs.com/mcp), or `https://docs.medusajs.com/llms.txt` and any docs page
   with `/index.html.md` appended.
4. Memory last. Hook names, workflow ids, input shapes and flags change between versions.

## Plan gate

Before a plan is executed, the `aaxis-medusa:architect-gate` agent checks that every extension-point choice cites a
`medusa-atlas` result or one of these references and is the right mechanism (`Verdict: approved|rejected`). SMALL changes
(`medusa-atlas gate small`) skip it.

## Rules that apply everywhere

- Core logic + configuration: a client requirement becomes a value (env, module option, data row), not a code
  branch on a mode, environment or client name (`config-driven-design.md`, with its limits).
- Business logic lives in workflows. A route validates (zod via `defineMiddlewares`), runs a workflow and returns.
- Mutations go through core-flows workflows or your own workflow, never through module services from a route or a
  subscriber, which skips links, events and compensation.
- Extend core flows with workflow hooks and `additional_data` before writing a new workflow or touching routes.
- Import from `@medusajs/framework/*` (`/utils`, `/types`, `/workflows-sdk`, `/http`, `/zod`) and
  `@medusajs/medusa/core-flows`; not from `@medusajs/utils`, `@medusajs/workflows-sdk` or other internals.
- Cross-module relations are links (`src/links`) read with `query.graph`; never reference another module's model in DML.
- Model change: `npx medusa db:generate <module>` then `npx medusa db:migrate`. Never edit an existing migration. Links
  are synced by `db:migrate` / `db:sync-links`, not generated.
- Never edit `node_modules/@medusajs/*`. Never create a route at a core route's path (it replaces the core route).
- Data changes for the demo or fixtures go through `medusa exec` scripts that call workflows; no raw SQL.
