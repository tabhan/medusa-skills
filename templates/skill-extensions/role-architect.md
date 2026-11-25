Medusa v2 project rules for the design. Installed by `/aaxis-medusa:setup`.

- **Name the extension mechanism for every change**: workflow hook (+ `additional_data`), new workflow, subscriber,
  scheduled job, link, new module, API route, admin widget or page. A change touching core commerce data that names none is
  incomplete.
- **Cite the atlas hit** per mechanism in *Conventions referenced*: the `medusa-atlas` command and the line it returned
  (`medusa-atlas hook product` -> `createProductsWorkflow.hooks.productsCreated`). "No hit, so we add our own" is valid
  only with the command that returned nothing. Never design from memory of a hook name.
- **Workflow first**: business logic is a workflow (steps with compensation); routes validate and call it, subscribers
  and jobs call it. Decide core-flow extension with `aaxis-medusa:solutions` `refs/extend-core-flow.md`, cross-module data
  with `refs/links-vs-relations.md`; cite the reference applied.
- Cross-module relations are links read with `query.graph`. Reject a design that references another module's model in
  DML, edits `node_modules/@medusajs`, overrides a core route path, or mutates through module services from a route.
- Take Medusa version facts (hook input shape, event name) from the installed package, not docs for another version.
- After the design and before the plan, run the `aaxis-medusa:architect-gate` agent (read-only; re-runs each cited
  query and `medusa-atlas unsafe`); `Verdict: rejected` blocks the plan. SMALL changes (`medusa-atlas gate small`: at most
  3 files outside `.medusa-ai/`, no risk path) skip the gate and need no verdict. On a replan pass `medusa-atlas gate
  diff --plan <plan>` so only changed sections are re-gated; after an approval run `medusa-atlas gate record --plan <plan>`.
- Admin UI changes name the injection zone (`medusa-atlas zone <fragment>`) or the route they add.
- Governing ADRs, once accepted under `docs/adrs/`: `*-medusa-extension-strategy.md`, `*-workflows-for-business-logic.md`,
  `*-medusa-test-harness.md`. List them in *System constraints*; a design departing from one escalates to
  `role-system-architect`.
