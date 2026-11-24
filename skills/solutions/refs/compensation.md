---
topic: compensation
medusa: ">=2.0.0"
---
# Steps, compensation and workflow-constructor limits

Verified against `@medusajs/workflows-sdk` AGENTS.md (2.23) and
https://docs.medusajs.com/learn/fundamentals/workflows/constructor-constraints.md.

## When

Writing any custom workflow or hook handler that changes data, calls a third party, or branches.

## Decision

| Situation | Do |
|---|---|
| Step writes data | return the undo input as the 2nd `StepResponse` arg and implement the compensation function |
| Step is read-only or its effect is idempotent and harmless | no compensation function |
| Step calls a third party that cannot be undone | do it **last**; or make the undo a real API call; mark failures with `StepResponse.permanentFailure(msg)` |
| Branch on workflow data | `when("name", { input }, ({ input }) => cond).then(() => steps)` |
| Compute a value from step results | `transform({ a, b }, ({ a, b }) => ...)` |
| Loop over a list | one step that loops internally, or `parallelize`; never `for`/`map` over workflow data in the constructor |
| Run a workflow from a workflow | `other.runAsStep({ input })`, never `.run()` |

## Recipe

```ts
const createBrandStep = createStep(
  "create-brand",
  async (input: { name: string }, { container }) => {
    const service = container.resolve("brand")
    const brand = await service.createBrands(input)
    return new StepResponse(brand, brand.id)          // output, compensate input
  },
  async (brandId, { container }) => {
    if (!brandId) return                              // compensation input may be undefined
    await container.resolve("brand").deleteBrands(brandId)
  }
)
```

- Compensation input defaults to the output when the 2nd argument is omitted. Pass only what the undo needs (ids,
  previous values), not the whole output.
- Idempotency: compensation can run after a partial step and can be retried; deleting by id and "restore previous value"
  are idempotent, "increment/decrement" is not. Store absolute previous values.
- Step config: `createStep({ name, maxRetries, retryInterval, timeout, async, ... }, fn)` or `.config({...})`.
  The same step used twice in one workflow needs a unique `.config({ name })`, else
  `Step <name> is already defined in workflow.`; `useQueryGraphStep` (fixed name `use-query-graph-step`) is the usual
  offender.
- Output and compensation input are serialised for storage: return plain data (no `Map`, no class instances).

## Gotchas

- The constructor runs once at definition time with proxies: no `if`, ternary, `??`, `||`, `?.`, `!!`, spread, loops,
  `try/catch` or `new Date()` on workflow data; it must not be `async`. Use `transform` / `when`.
- `when(...)` whose `.then` returns a non-step value needs a name (`when("name", ...)`); a missing `.then` throws on the
  next tick.
- Calling a step outside a `createWorkflow` constructor throws `createStep must be used inside a createWorkflow definition`.
- `throwOnError` on `.run()` defaults to `true`; with `false` you must read `errors` yourself.
- Workflow ids are global: a second `createWorkflow` with the same id re-registers it. Prefix custom ids.
- Hooks you declare with `createHook` are no-ops until consumed; one handler per hook.
- `emitEventStep` ties events to the workflow's event group and clears them on compensation: emit from inside the
  workflow, not by calling the event bus from a step.

## Atlas queries

`medusa-atlas step <fragment>` (reusable steps, `has_compensation`) · `medusa-atlas workflow <fragment>`

## Official pointers

`medusa-dev:building-with-medusa`; `node_modules/@medusajs/workflows-sdk/AGENTS.md`; docs: workflows.md,
workflows/constructor-constraints.md, workflows/compensation-function.md, workflows/conditions.md.
