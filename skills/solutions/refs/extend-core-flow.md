---
topic: extend-core-flow
medusa: ">=2.0.0"
---
# Extending a core flow: workflow hook vs new workflow vs subscriber

Verified against Medusa 2.23 (`@medusajs/core-flows`, `@medusajs/workflows-sdk`, `@medusajs/framework` AGENTS.md) and
https://docs.medusajs.com/learn/fundamentals/workflows/workflow-hooks.md.

## When

You need something to happen when core commerce does something (a product is created, a cart is completed, an order is
placed), or you need to change what a core action does or accepts. Run this decision before writing any workflow,
subscriber or route.

## Decision

Walk the rows top to bottom; take the first match.

| Need | Mechanism | Why |
|---|---|---|
| Run in the same transaction as the core action, roll back with it, or reject it | **Workflow hook** (`<workflow>.hooks.<hook>`) | the handler is a step of the core workflow: a throw compensates the whole run |
| Store custom fields sent by the client on a core create/update | **Hook + `additional_data`** (+ `additionalDataValidator` in `src/api/middlewares.ts`) | the route forwards `additional_data` to the workflow, which hands it to the hook |
| Block an action based on a rule | the workflow's **`validate` hook** (throw `MedusaError`) | several core workflows expose one (cart, customer account, ...); check with atlas |
| Influence a computed value (price, tax, promotion, shipping context) | **hook that returns a value** (`setPricingContext`, `setTaxLineContext`, `setPromotionContext`, ...) | the return value is consumed by later steps |
| Side effect that may be late or fail on its own: email, ERP/search sync, webhooks | **Subscriber** on the emitted event, which runs a workflow | runs outside the original request; no rollback of the core action; see Gotchas |
| No hook at the point you need, or the order of core steps must differ | **New workflow** that reuses core steps and `coreWorkflow.runAsStep(...)`, called from a **new route** | public composition API; the core flow stays untouched |
| A custom endpoint doing several things across modules | **New workflow + new route** | business logic lives in workflows, routes stay thin |
| Periodic work | **Scheduled job** in `src/jobs/` that runs a workflow | |

Never, in any row: edit `node_modules/@medusajs/*`; create a route file at a core route's path (it replaces the core
route entirely: `medusa-atlas route "<METHOD> <path>"` shows what you would shadow); call `createWorkflow` with a core
workflow id (re-registers and overrides it); mutate data through module services from a route.

Prefer, in order: hook, then new workflow reusing core pieces, then subscriber. A subscriber is for work that is not
integral to the flow; the docs say so too ("if the action is integral to the main flow, use workflow hooks").

## Recipe: store custom data from the request through a hook

1. Ask atlas, then confirm the hook's input shape in the workflow's `.d.ts`:
   `medusa-atlas hook product` -> `createProductsWorkflow.hooks.productsCreated`, input `{ products, additional_data }`.
2. Declare what `additional_data` may contain. The route rejects anything not declared. Import zod from the framework,
   never from your own `zod` install:

```ts
// src/api/middlewares.ts
import { defineMiddlewares } from "@medusajs/framework/http"
import { z } from "@medusajs/framework/zod"

export default defineMiddlewares({
  routes: [
    {
      method: "POST",
      matcher: "/admin/products",
      additionalDataValidator: { erp_id: z.string().optional() },
    },
  ],
})
```

3. Put the real work in your own workflow (testable, compensatable) and call it from the hook:

```ts
// src/workflows/hooks/product-created.ts   (any file under src/workflows is loaded)
import { createProductsWorkflow } from "@medusajs/medusa/core-flows"
import { StepResponse } from "@medusajs/framework/workflows-sdk"
import { syncErpIdWorkflow } from "../sync-erp-id"

createProductsWorkflow.hooks.productsCreated(
  async ({ products, additional_data }, { container }) => {
    if (!additional_data?.erp_id) {
      return new StepResponse([], [])
    }
    const { result } = await syncErpIdWorkflow(container).run({
      input: { product_ids: products.map((p) => p.id), erp_id: additional_data.erp_id as string },
    })
    return new StepResponse(result, result)
  },
  async (created, { container }) => {
    // undo what the handler did; `created` is the 2nd arg given to StepResponse and may be undefined
    if (!created?.length) return
  }
)
```

   If your inner workflow fails it rolls itself back and the throw fails the core workflow; if a *later* core step
   fails, the hook compensation (second function) is what must undo the inner run's committed result.
4. Run the integration test through the real route (`refs/integration-tests.md`): create a product with
   `additional_data`, assert the side effect, then create one without it.

Recipe for "new workflow around a core one":

```ts
const created = createProductsWorkflow.runAsStep({ input: { products: transformedInput } })
```

inside your `createWorkflow` constructor, followed by your own steps. Use `useQueryGraphStep` (rename with
`.config({ name })` when used twice) to read, `createRemoteLinkStep` to link.

## Gotchas

- **One handler per hook per application.** A second `hooks.<name>(...)` registration throws
  `Cannot define multiple hook handlers for the <name> hook` at boot. Two features needing the same hook share one
  handler that fans out to workflows. Search the project first: `medusa-atlas hook <name>` shows project handlers.
- **Hooks run for every caller of the workflow**, not just the API route: seed scripts, `batchProductsWorkflow` (its
  `create` branch calls `createProductsWorkflow.runAsStep` with only `products`, so `additional_data` is `undefined`
  there), other workflows. Guard with `additional_data?.x`; never assume the key exists.
- `additional_data` is typed `Record<string, unknown> | undefined`; narrow before use. It only exists on routes that
  accept it; the validator must be registered for that exact matcher and method.
- Hook input shapes, hook names, workflow ids and step ids are public API of the installed version; they can change
  across upgrades. Re-run atlas after an upgrade; do not copy hook names from older docs or memory.
- Hook handlers run inside the request: slow work (HTTP to third parties) makes the API call slow and a failure
  fails the core action. If that is not what you want, use a subscriber.
- Compensation: a handler that returns nothing has nothing to compensate; if it writes, return
  `new StepResponse(output, compensateInput)` and undo it in the second function (guard `undefined`).
- **Subscribers**: event names differ by emitter. Workflows emit commerce events (`product.created`, via
  `emitEventStep`, grouped and cleared if the workflow rolls back); module services emit ORM-level events
  (`product.product.created`). Pick the one atlas shows for the flow you care about (`medusa-atlas event product`).
  With the local event bus, delivery is in-process and not durable, and a short-lived `medusa exec` script can exit
  before subscribers run; use the Redis event module in production and make subscribers idempotent.
  A subscriber file needs `export const config: SubscriberConfig = { event: "..." }` or it is skipped with a warning.
- Workflow constructors run once at definition time: no `if`, loops, `??`, `?.`, spread or `new Date()` on workflow
  data; use `transform` and `when(...).then(...)` (see `refs/compensation.md`).
- Adding a step that a workflow already uses twice needs a unique `.config({ name })`.
- Mutating from a route through a module service skips links, events and compensation; run the core workflow
  (`createProductsWorkflow(req.scope).run(...)`) instead.

## Atlas queries

`medusa-atlas hook <workflow>` · `medusa-atlas workflow <name>` · `medusa-atlas event <name>` ·
`medusa-atlas route "<METHOD> <path>"` · `medusa-atlas middleware <matcher>` · `medusa-atlas unsafe <term>`

## Official pointers

`medusa-dev:building-with-medusa` (workflows, API routes); `node_modules/@medusajs/core-flows/AGENTS.md`;
docs: workflow-hooks.md, api-routes/additional-data.md, events-and-subscribers.md,
`resources/commerce-modules/product/extend.md` (worked example with a link and both create/update hooks).
