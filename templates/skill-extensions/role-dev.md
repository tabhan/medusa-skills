Medusa v2 rules for implementation. Installed by `/aaxis-medusa:setup`. Commands run from the backend app directory
(`apps/backend` in the starter layout) with the project's package manager (`<pm>`; read `packageManager` in the root
`package.json`).

**Before writing**: run `medusa-atlas search <term>` (or the specific subcommand) for the hook, event, route or step you
are about to use, and open the `dist` line it returns before relying on a signature.

**Rules**
- Import from `@medusajs/framework/*` (`/utils`, `/types`, `/workflows-sdk`, `/http`, `/zod`) and
  `@medusajs/medusa/core-flows`; never `@medusajs/utils`, `@medusajs/workflows-sdk` or `@medusajs/medusa/...` internals.
  Build validators with `z` from `@medusajs/framework/zod`, not a project-installed `zod`.
- Business logic in workflows. A route handler validates through a middleware (`defineMiddlewares` +
  `validateAndTransformBody` / `validateAndTransformQuery`), runs a workflow with `req.scope`, returns. No module-service
  mutations from routes or subscribers.
- Reuse core before writing: hook + `additional_data` (`src/workflows/hooks/`), then your own workflow reusing core steps
  and `coreWorkflow.runAsStep`, then a subscriber. One handler per hook; check `medusa-atlas hook <name>` for an
  existing project handler first.
- Workflow constructors are not ordinary code: no `if`/loops/`??`/`?.`/spread on workflow data; use `transform` and
  `when(...).then(...)`. Every step that writes returns compensation input and implements the undo (guard `undefined`).
  A step used twice gets a unique `.config({ name })`.
- Model change: `<pm> exec medusa db:generate <module>` then `<pm> exec medusa db:migrate`. Never edit an existing
  migration; never hand-write SQL for data changes (use a workflow or a `medusa exec` script). Link definitions
  (`src/links/`) are applied by `db:migrate` / `db:sync-links`, not by `db:generate`.
- Never edit `node_modules/@medusajs/*`; never add a route at a core route's path.
- Subscribers export `config: SubscriberConfig` with `event`; jobs export `config` with `name` and `schedule`; helpers
  inside `src/jobs` or `src/subscribers` start with `_` or live elsewhere (every other file there is loaded).
- Admin code: `defineWidgetConfig` with a zone that exists (`medusa-atlas zone`), components from `@medusajs/ui`.

**Fast gates** (the project's own scripts; Postgres must be running for integration layers)
- Typecheck: `<pm> exec tsc --noEmit` in the backend directory. Lint: `<pm> run lint` (`medusa lint`).
- Unit: `<pm> run test:unit`. Module: `<pm> run test:integration:modules`. HTTP/workflow:
  `<pm> run test:integration:http`. A single file: append `-- <path>` (the scripts set `TEST_TYPE`, so do not call jest
  directly). See `aaxis-medusa:solutions` `refs/integration-tests.md`.
- After a model, link or module change, rebuild the atlas: `medusa-atlas build`.
