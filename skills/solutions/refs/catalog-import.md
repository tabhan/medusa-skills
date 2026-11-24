---
topic: catalog-import
medusa: ">=2.0.0"
---
# Importing an external catalog (products, categories, variants, prices, images)

Verified against Medusa 2.23: `@medusajs/core-flows` (`createProductsWorkflow`, `createProductCategoriesWorkflow`,
`createInventoryLevelsWorkflow`, `uploadFilesWorkflow`), `@medusajs/product` / `pricing` / `inventory` AGENTS.md, and a
working seed in `apps/backend/src/scripts/seed-demo-products.ts` of the DTC starter. Docs:
https://docs.medusajs.com/learn/fundamentals/custom-cli-scripts.md, `resources/commerce-modules/product.md`.

## When

Loading a scraped or exported catalog (for example a Salesforce Commerce Cloud product JSON) into Medusa for a demo or a
migration. Not for the Admin CSV import (fine for files in Medusa's own template; use it if the data already fits),
and not for ongoing sync (that is a scheduled job + workflow, same building blocks).

## Decision

| Question | Answer |
|---|---|
| Write path | **Core workflows from a `medusa exec` script**, never SQL and never `productModuleService.createProducts` (that skips price sets, inventory items, sales channel and shipping-profile links, events) |
| One big call or batches | **Batches of 10-25 products** through `createProductsWorkflow`; hard cap 100. One failing product rolls back its whole batch |
| Create vs update | **Create-only, skip existing handles** by default (idempotent re-runs). Update is a separate mode: match by `handle`, variants by `sku`, run `updateProductsWorkflow` |
| `batchProductsWorkflow` | Avoid for imports: it runs create, update and delete in parallel and its create branch forwards only `products` (no `additional_data`, so your hooks see none) |
| Options | **Inline exclusive options per product** (`options: [{ title, values }]`) unless the storefront needs one shared facet across products; then create global options first and reference `{ id }` |
| Images | Store URLs as given (`images: [{ url }]`), or **download then `uploadFilesWorkflow`** and store the returned URLs (see below) |
| Stock | Decide explicitly: `manage_inventory: false` per variant, or create inventory levels at the stock location. The default is neither (see Gotchas) |

## Recipe

Split it in three stages so each is testable and re-runnable.

**1. Normalise (pure, no Medusa).** Convert the source JSON to a small typed shape and validate it. Everything about
the source's quirks stays here:

```ts
// src/scripts/lib/catalog-types.ts
export type NCategory = { ext_id: string; name: string; parent_ext_id?: string }
export type NVariant = {
  sku: string                          // unique across the whole store
  options: Record<string, string>      // option title -> value; must cover every product option
  prices: Record<string, number>       // currency code (lowercase) -> amount in MAJOR units (20.5, not 2050)
}
export type NProduct = {
  ext_id: string                       // the source id, kept in product.external_id
  title: string
  description?: string
  category_ext_ids: string[]
  images: string[]                     // first one becomes the thumbnail
  options: { title: string; values: string[] }[]
  variants: NVariant[]
}
```

Validate before touching the database: every variant has a sku, no duplicate sku or option combination inside a
product, every option value used by a variant is listed, prices are finite numbers, currencies are in the store's
supported currencies. Fail with a report of all problems, not at the first.

**2. Plan against the live store (read-only).** `query.graph` for: a sales channel, a shipping profile, a stock location,
supported currencies (`store.supported_currencies.currency_code`), existing categories (`product_category`,
`external_id`/`handle`), existing handles (`product`, `handle`), existing skus (`product_variant`, `sku`). Throw
`MedusaError(NOT_FOUND)` if a prerequisite is missing. Print counts (to create / to skip / invalid) and stop here when
the second positional argument is `dry-run`.

**3. Apply, in dependency order.**

```ts
// src/scripts/import-catalog.ts
// npx medusa exec ./src/scripts/import-catalog.ts ./data/catalog.normalised.json [dry-run]
import { readFileSync } from "node:fs"
import {
  createInventoryLevelsWorkflow,
  createProductCategoriesWorkflow,
  createProductsWorkflow,
} from "@medusajs/medusa/core-flows"
import {
  ContainerRegistrationKeys,
  MedusaError,
  ProductStatus,
  toHandle,
} from "@medusajs/framework/utils"
import type { ExecArgs } from "@medusajs/framework/types"
import type { NCategory, NProduct } from "./lib/catalog-types"

const BATCH = 20

// Page explicitly: do not rely on an unpaginated query.graph returning every row.
type Q = { graph: (input: any) => Promise<{ data: any[] }> }
async function fetchAll(query: Q, entity: string, fields: string[], filters?: Record<string, unknown>) {
  const rows: any[] = []
  for (let skip = 0; ; skip += 500) {
    const { data } = await query.graph({ entity, fields, filters, pagination: { skip, take: 500, order: { id: "ASC" } } })
    rows.push(...data)
    if (data.length < 500) return rows
  }
}

export default async function importCatalog({ container, args }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const [file, mode] = args ?? []
  const { categories, products } = JSON.parse(readFileSync(file, "utf8")) as {
    categories: NCategory[]
    products: NProduct[]
  }

  const [{ data: [channel] }, { data: [profile] }, { data: [location] }] = await Promise.all([
    query.graph({ entity: "sales_channel", fields: ["id"] }),
    query.graph({ entity: "shipping_profile", fields: ["id"] }),
    query.graph({ entity: "stock_location", fields: ["id"] }),
  ])
  if (!channel || !profile || !location) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "Missing sales channel, shipping profile or stock location")
  }

  // Categories: parents before children, keyed by the source id kept in external_id.
  const existing = await fetchAll(query, "product_category", ["id", "external_id"])
  const categoryId = new Map(existing.map((c) => [c.external_id as string, c.id as string]))
  let pending = categories.filter((c) => !categoryId.has(c.ext_id))
  while (pending.length) {
    const ready = pending.filter((c) => !c.parent_ext_id || categoryId.has(c.parent_ext_id))
    if (!ready.length) throw new MedusaError(MedusaError.Types.INVALID_DATA, "Category cycle or missing parent")
    if (mode !== "dry-run") {
      const { result } = await createProductCategoriesWorkflow(container).run({
        input: {
          product_categories: ready.map((c) => ({
            name: c.name,
            handle: toHandle(`${c.name}-${c.ext_id}`),
            is_active: true,
            external_id: c.ext_id,
            parent_category_id: c.parent_ext_id ? categoryId.get(c.parent_ext_id) : undefined,
          })),
        },
      })
      result.forEach((r, i) => categoryId.set(ready[i].ext_id, r.id))
    }
    pending = pending.filter((c) => !ready.includes(c))
  }

  // Products: skip handles that exist, create the rest in batches.
  const handleOf = (p: NProduct) => toHandle(`${p.title}-${p.ext_id}`)
  const taken = await fetchAll(query, "product", ["handle"])
  const takenHandles = new Set(taken.map((p) => p.handle))
  const todo = products.filter((p) => !takenHandles.has(handleOf(p)))
  logger.info(`${todo.length} to create, ${products.length - todo.length} already present`)
  if (mode === "dry-run") return

  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH)
    try {
      await createProductsWorkflow(container).run({
        input: {
          products: batch.map((p) => ({
            title: p.title,
            handle: handleOf(p),
            description: p.description,
            external_id: p.ext_id,
            status: ProductStatus.PUBLISHED,
            thumbnail: p.images[0],
            images: p.images.map((url) => ({ url })),
            shipping_profile_id: profile.id,
            sales_channels: [{ id: channel.id }],
            category_ids: p.category_ext_ids.map((id) => categoryId.get(id)!).filter(Boolean),
            options: p.options,
            variants: p.variants.map((v) => ({
              title: Object.values(v.options).join(" / "),
              sku: v.sku,
              options: v.options,
              prices: Object.entries(v.prices).map(([currency_code, amount]) => ({ currency_code, amount })),
            })),
          })),
        },
      })
    } catch (e) {
      logger.error(`batch at ${i} failed, nothing from it was kept: ${(e as Error).message}`)
      // optionally retry the batch one product at a time and record the failing ext_id
    }
    logger.info(`${Math.min(i + BATCH, todo.length)}/${todo.length}`)
  }

  // Stock: one level per inventory item that has none at this location.
  const items = await fetchAll(query, "inventory_item", ["id", "location_levels.location_id"])
  const missing = items.filter((it) => !it.location_levels?.some((l) => l?.location_id === location.id))
  for (let i = 0; i < missing.length; i += 200) {
    await createInventoryLevelsWorkflow(container).run({
      input: {
        inventory_levels: missing.slice(i, i + 200).map((it) => ({
          location_id: location.id,
          inventory_item_id: it.id,
          stocked_quantity: 100,
        })),
      },
    })
  }
}
```

Adapt, do not paste blindly: this is the shape. Types of `query.graph` rows are loose; narrow them. Run it twice
and check the second run creates nothing.

**Images.** Remote URLs from a scraped site may be blocked, rate-limited or removed, so for anything beyond a quick
demo download them in a separate step into a local folder (retry, content-type check), then upload:

```ts
import { uploadFilesWorkflow } from "@medusajs/medusa/core-flows"
const { result } = await uploadFilesWorkflow(container).run({
  input: { files: [{ filename: "a.jpg", mimeType: "image/jpeg", content: buf.toString("base64"), access: "public" }] },
})
const url = result[0].url   // use this in images: [{ url }]
```

`images` accepts only `url` (+ `metadata`); order in the array is the display order. Variant-specific images are assigned
after creation with `batchVariantImagesWorkflow` (`{ variant_id, add: [image ids] }`); variants without assigned images
show the product's general ones.

**Prices.** Amounts are major units in the Pricing Module. One price per currency covers every region using it. Region-
or rule-specific prices use `rules: { region_id }`. Do not import a source "sale" price as a second plain price for the
same currency; model sales as a price list (`createPriceListsWorkflow`) or keep the original list price.

**Categories.** The tree comes from `parent_category_id`; deleting a category with children throws. Keep the source id in
`external_id` to make reruns and mapping trivial. `handle` is unique; if you let it default it is the slug of the name,
which collides for repeated names under different parents, so build handles from name + source id.

## Verify (do this, do not assume)

1. Counts: `query.graph` totals for products, variants, categories equal the plan.
2. A product through the Store API: `GET /store/products?handle=<h>&fields=*variants.calculated_price` with
   `x-publishable-api-key` and a `region_id` or `currency_code`; `calculated_price` must be present, otherwise the
   currency/region has no price or the sales channel is not linked to the key.
3. Stock: add to cart and check availability; no inventory level at a location linked to the sales channel makes variants
   unavailable.
4. Second run is a no-op.

## Gotchas

- **Inventory trap**: `manage_inventory` defaults to `true`, so creating a variant also creates an inventory item (copying
  the sku) with **no stock level**: the variant is not purchasable until a level exists (or `manage_inventory: false`
  / `allow_backorder: true`). The stock location must also be linked to the sales channel
  (`linkSalesChannelsToStockLocationWorkflow`) for availability to resolve.
- **Uniqueness**: `product.handle` and `product_variant.sku` are unique (soft-deleted rows excluded). Duplicate option
  combinations in a product throw. Variant `options` must cover every product option, and a product with no options
  is rejected (`Product options are not provided for: [...]`): give single-variant products a "Default" option.
- `query.graph` without `pagination` is not guaranteed to return every row: page explicitly (`fetchAll` above) when
  reading "all existing handles/skus", or the skip-existing check silently misses rows and the rerun hits the unique
  index.
- A handle with characters that are not URL-safe throws; derive it with `toHandle`, never from raw text.
- `status` defaults to draft, and the Store API only returns published products in the publishable key's sales channels.
  A missing `shipping_profile_id` does not fail the workflow (the link is skipped), but such a product has no shipping
  options at checkout; always set it.
- Tags and collections must exist before you reference their ids (`tag_ids`, `collection_id`).
- Events: `product.created` is emitted asynchronously per batch. Subscribers or a search index fed by it may lag, and a
  `medusa exec` process can exit before async subscribers finish; wait or replay ingestion explicitly (the starter's
  `seed-demo-products.ts` does this for its search module).
- Option values: option titles and values are case-sensitive strings; normalise "Red"/"red" in stage 1.
- Large scrape: do not hold all products in one workflow input; memory and the single transaction grow with the batch.
- Never edit migrations or write SQL to "fix" a bad import; delete the imported products with `deleteProductsWorkflow`
  (filter by `external_id`/handle prefix) and rerun.
- Keep `metadata` for source fields you will not model (brand, source url); if you need to query by it, model it (see
  `links-vs-relations.md`).

## Atlas queries

`medusa-atlas workflow product` · `medusa-atlas workflow category` · `medusa-atlas step inventory` ·
`medusa-atlas hook products` (a project hook on `productsCreated` will fire for every batch) ·
`medusa-atlas model product.Product` · `medusa-atlas link product`

## Official pointers

`medusa-dev:building-with-medusa`; `node_modules/@medusajs/product/AGENTS.md`, `.../pricing/AGENTS.md`,
`.../inventory/AGENTS.md`, `.../core-flows/AGENTS.md`; docs: custom-cli-scripts.md (and its seed-data page), product
module guides (price, variant-inventory), `resources/references/medusa-workflows/createProductsWorkflow.md`.
