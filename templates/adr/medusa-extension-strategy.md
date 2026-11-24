# ADR-{{NNNN}}: Extend Medusa only through its supported extension points

**Status:** Proposed
**Supersedes:** — · **Superseded by:** —

## Context
The backend is a Medusa v2 application whose core commerce flows (products, carts, orders, pricing, inventory) ship in
`@medusajs/*` packages and change between minor versions. Customisations must survive upgrades and stay reviewable,
and the framework isolates modules, so another module's tables cannot be reached directly.

## Decision
We will extend Medusa only through its supported extension points, preferring them in this order: workflow hooks with
`additional_data`; new workflows reusing core steps; subscribers and scheduled jobs; module links; custom modules; admin
widgets and routes. We will not edit `node_modules/@medusajs/*`, will not create a route at a core route's path, and
will not fork or replace a core module.

## Consequences
Easier: upgrades are a dependency bump plus re-checking the hooks we consume; every customisation is a small, local file
under `src/`; reviewers can check the mechanism against the extension-point index (`medusa-atlas`).
Harder: we can only change what a hook, step or event exposes (one handler per hook, input shapes can change per
version); a behaviour with no seam needs a new workflow or module rather than a one-line patch.
To revisit when: two or more features in one quarter need the same behaviour that no hook, event or reusable step
exposes, or an upgrade breaks more than three consumed hooks.
