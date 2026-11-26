---
topic: url-handles
medusa: ">=2.0.0"
---
# URL handles

## When

Any public URL of a product, category, collection or CMS page; a storefront route; a handle field on a custom model;
a request for a URL prefix (`/products/`, `/p/`) or a country prefix (`/<countryCode>/`).

## Decision

- **A public URL is its handle path, nothing else.** No type prefix and no country prefix. Products, categories,
  collections and CMS pages share one URL space at the root. A country or locale prefix is a per-project
  customization, never a platform default. It comes from the Medusa Next.js starter, not from Medusa.
- **A handle follows Medusa's rule, for every entity, CMS pages included**: `isValidHandle` from
  `@medusajs/framework/utils`. That means lowercase letters of any script, digits, and single inner hyphens. There is
  no `/` and no uppercase. Medusa enforces it on products (`validateProductPayload`). Apply the same function
  everywhere else; never write a second regex.
- **One segment per handle; depth comes from hierarchy.**
  - Category paths come from the parent chain (`/tecnologia/televisores`).
  - CMS page paths come from a parent page.
  - Products stay one segment.
  - Never put `/` into a handle.
- **Uniqueness is per full path across every type**, plus the storefront's reserved first segments (`cart`,
  `checkout`, `account`, `search`, ...). The storefront declares that list once. Every writer checks it before the
  write: Medusa admin routes for products, categories and collections, and the CMS save of a page.
- **The storefront resolves one root route.** A path finds the entity that owns it; nothing found answers 404.

## Recipe

1. Validate the handle format with `isValidHandle` at every writer.
2. Before a write, check path collisions:
   - **Medusa**: a middleware on `POST /admin/products[/:id]`, `/admin/product-categories[/:id]`,
     `/admin/collections[/:id]`. The category workflows only have post-write hooks (`categoriesCreated`,
     `categoriesUpdated`), so a hook would write and then roll back. A middleware rejects with 400 before the write.
   - **CMS**: the page collection's `beforeValidate` queries Medusa through its store or admin API.
3. Writers that bypass the admin API (imports, `medusa exec`) call the same collision function before their workflow.

## Gotchas

- A category handle is not validated by Medusa core; only products are. Validate categories and collections yourself.
- `product_category.handle` is unique across ALL categories (`IDX_category_handle_unique`), not per parent. Two
  children named `ofertas` under different parents cannot both exist: suffix the parent (`ofertas-tecnologia`). Paths
  stay hierarchical; only the last segment carries the suffix.
- Renaming a handle changes the URL. Decide on redirects explicitly; never leave old links to 404 silently.

## Atlas queries

`medusa-atlas search product-categories`, `medusa-atlas search "middlewares /admin/products"`.

## Official pointers

`node_modules/@medusajs/utils/dist/common/validate-handle.js`; Medusa docs: API route middlewares.
