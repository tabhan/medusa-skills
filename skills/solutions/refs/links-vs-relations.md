---
topic: links-vs-relations
medusa: ">=2.0.0"
---
# Links vs in-module relations

Verified against Medusa 2.23 (`@medusajs/link-modules`, `@medusajs/query`, `@medusajs/utils` `defineLink`) and
https://docs.medusajs.com/learn/fundamentals/module-links.md, `.../module-links/link.md`, `.../data-models/relationships.md`.

## When

Your data must relate to other data: a custom model to a product, two of your own models to each other, an id kept
from an external system. Decide where the relation lives before creating a model.

## Decision

| Situation | Use | Notes |
|---|---|---|
| Both models are in **your** module | **DML relation** (`model.hasMany`, `hasOne`, `belongsTo`, `manyToMany`) | foreign key or pivot table in your module's migration; `.cascades({ delete: [...] })` for child deletion |
| One side is a **core** (or another custom) module's model | **`defineLink`** in `src/links/` | modules are isolated: you cannot reference another module's model in DML |
| You only need to *read* the other record and already store its id in a column | **read-only link** (`readOnly: true`, `field: "product_id"`) | no link table, no integrity check, one direction only |
| The relation carries data of its own (position, flag, date) | link with `database.extraColumns`, or a third model in your module with two `belongsTo` | extra columns live in the link table and are set via `data` in `link.create` |
| The other side is outside the database (third-party id) | plain text column, optionally read-only link only if it points at a Medusa model | |

Rules of thumb: put models that change together and are queried together in one module with real relations. Reach for
links only across a module boundary. Never copy a core entity's columns into your model to avoid a link.

## Recipe: link a custom model to Product

1. Model and module exist (`src/modules/<name>/` with `Module("<name>", { service })`, registered in
   `medusa-config.ts` `modules: [{ resolve: "./src/modules/<name>" }]`; the key must match `/^[a-zA-Z_][0-9a-zA-Z_]*$/`,
   so no dashes).
2. Define the link. `linkable` comes from each module's default export:

```ts
// src/links/product-brand.ts
import ProductModule from "@medusajs/medusa/product"
import BrandModule from "../modules/brand"
import { defineLink } from "@medusajs/framework/utils"

export default defineLink(
  { linkable: ProductModule.linkable.product, isList: true }, // a brand has many products
  BrandModule.linkable.brand
)
```

   `isList: true` on a side means one record of the *other* side can be linked to many records of this side (here: one
   brand to many products); check direction with `medusa-atlas link product` (core links) and the docs "directions"
   page; a wrong `isList` is a data-integrity rule, not a typing detail. Options per side: `{ linkable, isList?, deleteCascade?, alias?, field? }`; third argument:
   `{ database: { table?, idPrefix?, extraColumns? }, readOnly? }`.
3. Create the table: `npx medusa db:migrate` (runs migrations and syncs links) or `npx medusa db:sync-links`.
   Links are NOT MikroORM migrations: `db:generate` does not produce them, and removing a link file plans a DROP TABLE
   that `db:sync-links` asks to confirm (`--execute-all` drops without asking).
4. Create/dismiss links **inside a workflow** so they roll back: `createRemoteLinkStep` / `dismissRemoteLinkStep` /
   `removeRemoteLinkStep` (cascade) from `@medusajs/medusa/core-flows`. Outside workflows (scripts) resolve
   `ContainerRegistrationKeys.LINK` and call `link.create / dismiss / delete / restore`:

```ts
await link.create({
  [Modules.PRODUCT]: { product_id: "prod_123" },
  brand: { brand_id: "brand_123" },        // module key, then `<model_snake>_id`
  data: { position: 1 },                   // only if extraColumns declared
})
```

   Keys must appear in the same order as the link definition (product first here).
5. Read across the link with Query, never by joining tables or resolving two services by hand:

```ts
const query = container.resolve(ContainerRegistrationKeys.QUERY)
const { data } = await query.graph({
  entity: "product",
  fields: ["id", "title", "brand.*"],         // from a brand, the list side is "products.*"
  filters: { brand: { name: "Acme" } },       // filter on linked properties: Medusa >= 2.18 (this repo: 2.23)
})
```

   In workflows use `useQueryGraphStep` (fixed step name `use-query-graph-step`; give each repeat a unique
   `.config({ name })`). To filter or paginate the linked records themselves, query the link entity instead
   (`entity: ProductBrandLink.entryPoint`, the default export of the link file, then select the link columns and
   `product.*` / `brand.*`).

## Gotchas

- Link tables hold ids only, no foreign keys. Deleting a record does not clean its links unless the link has
  `deleteCascade` and you delete through `link.delete` / `removeRemoteLinkStep`, or you `dismiss` explicitly.
  Soft-deleted records need `link.restore`.
- Integrity constraints on `link.create`: a one-to-one or the "one" side of a one-to-many throws if the record is
  already linked elsewhere; many-to-many has none. To re-link, `dismiss` first (or `updateRemoteLinksStep`).
- The link table name derives from module names and model **table** names (`product_product_blog_post`). Renaming a
  module or a model table makes Medusa plan a drop + create; keep the old name with `database: { table: "..." }`.
- Link definitions that fail to initialise are logged ("Error initializing link modules") and then `link` is
  undefined at runtime; check boot logs after adding one.
- `filterable` on a link input is deprecated (Index Module only). `query.index()` is deprecated: use `query.graph()`
  with nested filters.
- Read-only links are one-directional; define a second link for the inverse.
- Cross-module `query.graph` filters are pushed down to SQL only when every hop is a link/FK in the same database;
  otherwise they run in memory after fetch. For large catalogs filter on indexed core fields first.
- In-module relations: change them like any model change (`npx medusa db:generate <module>` then `db:migrate`); never
  edit an existing migration.
- Do not define a link to "extend" a core model with a plain scalar; store it in `metadata` of the core record or
  in a linked custom model, according to whether you query by it.

## Atlas queries

`medusa-atlas link <module-or-model>` (core and project links, `isList`, cascade) · `medusa-atlas model <module>.<Model>` ·
`medusa-atlas module <name>` · `medusa-atlas unsafe <term>` (gotchas such as CRUD on linked entities without dismiss)

## Official pointers

`medusa-dev:building-with-medusa`; `node_modules/@medusajs/link-modules/AGENTS.md`, `.../query/AGENTS.md`; docs:
module-links.md, module-links/link.md, module-links/read-only.md, module-links/custom-columns.md,
data-models/relationships.md, modules/isolation.md, query.md. Note: the custom-columns docs page names the step
`createRemoteLinksStep`; the exported name in 2.23 is `createRemoteLinkStep`.
