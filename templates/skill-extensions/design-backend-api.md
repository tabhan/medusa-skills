Medusa v2 API design. Installed by `/aaxis-medusa:setup`. Replaces "controller" thinking with file-based routes.

- Routes are files: `src/api/{admin,store}/<path>/route.ts` exporting `GET|POST|DELETE|...`; dynamic segments are
  `[id]` directories; the file must be named `route.ts`. A route file at a core route's path **replaces** that core route:
  run `medusa-atlas route "<METHOD> <path>"` and never design over a hit. Prefer a new path or a hook.
- **Changing a core endpoint's behaviour is a hook, not a route**: `additional_data` on the core route
  (`additionalDataValidator` in `src/api/middlewares.ts`) plus a workflow hook. State the hook and the validator keys
  (cite `aaxis-medusa:solutions` `refs/extend-core-flow.md`).
- Validation is one zod schema per route, built with `z` from `@medusajs/framework/zod`, attached in
  `src/api/middlewares.ts` via `validateAndTransformBody` / `validateAndTransformQuery`; the response type reuses it
  or a `HttpTypes` type. Name the file holding the schema.
- Auth per route: `/admin/*` is authenticated for admin users by default, `/store/*` needs a publishable API key
  (`x-publishable-api-key`) and customer auth where relevant; opt out only with an explicit `AUTHENTICATE = false`
  export and a stated reason. State which `authenticate(...)` actors and methods apply.
- The handler calls exactly one workflow for any write; the design names it. Reads use `query.graph` with explicit
  `fields`. Errors are `MedusaError` types (`INVALID_DATA`, `NOT_FOUND`, `NOT_ALLOWED`, ...), which fix the status code.
- Pagination follows Medusa's `limit`/`offset` query config with `validateAndTransformQuery`; name the default and
  maximum.
