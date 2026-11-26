Medusa v2 test commands and layers. Installed by `/aaxis-medusa:setup`. The backend's HTTP and workflow layer is
proven with Medusa's own runner (ADR `medusa-test-harness`), against a real Postgres; there is no separate
backend deployment to point E2E at.

**Run command** (from the backend app directory, `apps/backend` in the starter layout, with the project's package
manager; the backend has no plain `test` script, and the root `<pm> run test` runs nothing there):

| Layer | Command |
|---|---|
| Routes, workflows, hooks, links, subscribers | `<pm> run test:integration:http` |
| A custom module's service and models | `<pm> run test:integration:modules` |
| Pure units | `<pm> run test:unit` |
| One file or test | `<pm> run test:integration:http -- <path>` or `-- -t "<name>"` |

- Postgres reachable via `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD` (defaults `localhost`, `5432`, `postgres`);
  each suite gets and drops its own database, so a green run does not need a seeded dev database. Run with
  `--runInBand`-style serial scripts as shipped; do not add workers.
- A feature that adds a hook, route or workflow owes a test through the real route (`api_AC_<n>_*`) and, for a hook, one
  for the path without `additional_data`.
- Store routes need a publishable key (`x-publishable-api-key`), admin routes an admin credential; a test that gets
  401 or 404 on a store route usually lacks the key or the product is not in the key's sales channel.
- Data written by the feature is asserted through `query.graph` or the API, not raw SQL.
- Browser E2E exists only if the project has a storefront (`apps/storefront`) and an ADR naming an E2E framework; a
  backend-only change records its ACs as proven at the API layer and says so in the report, never as an E2E pass.

For browser e2e (playwright-bdd features, seeders, isolated environment, conformance and waivers) follow the `aaxis-medusa:testing` skill; quote harness mechanics from the project's own testing doc.
