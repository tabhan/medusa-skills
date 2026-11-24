Medusa v2 project rules for the design. Installed by `/aaxis-medusa:setup`.

- **Name the extension mechanism for every change**, chosen from: workflow hook (+ `additional_data`), new workflow,
  subscriber, scheduled job, link, new module, API route, admin widget or page. A change that touches core commerce
  data and names none of them is incomplete.
- **Cite the atlas hit** for each mechanism in *Conventions referenced*: the `medusa-atlas` command and the line it
  returned (for example `medusa-atlas hook product` -> `createProductsWorkflow.hooks.productsCreated`). "No hit, so we add
  our own" is a valid answer only with the command that returned nothing. Do not design from memory of a hook name.
- **Workflow first**: business logic is a workflow (steps with compensation); routes validate and call it, subscribers and
  jobs call it. Extending a core flow is decided with `aaxis-medusa:solutions` `refs/extend-core-flow.md`; cross-module
  data with `refs/links-vs-relations.md`. Cite the reference you applied.
- Cross-module relations are links read with `query.graph`; a design that references another module's model in DML,
  edits `node_modules/@medusajs`, overrides a core route path, or mutates through module services from a route is rejected.
- Name the Medusa version facts you relied on (hook input shape, event name) from the installed package, not from docs for
  another version.
- After the design is written and before the plan, run the `aaxis-medusa:architect-gate` agent on it (read-only; it re-runs
  each cited `medusa-atlas` query and `medusa-atlas unsafe`). `Verdict: rejected` blocks the plan until the design is fixed.
- Admin UI changes name the injection zone (`medusa-atlas zone <fragment>`) or the route they add.
- Governing ADRs for this stack, once accepted under `docs/adrs/`: `*-medusa-extension-strategy.md`,
  `*-workflows-for-business-logic.md`, `*-medusa-test-harness.md`. List them in *System constraints*; a design that
  departs from one escalates to `role-system-architect`.
