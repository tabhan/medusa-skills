---
topic: testing-conformance
medusa: ">=2.0.0"
---
# Conformance: invariants, options, defaults, waivers

## Three kinds

| Kind | Rule | Example |
|---|---|---|
| Invariant | Must hold under any valid configuration; tagged `@conformance` with a stable `@CONF-<AREA>-<NNN>` id | Anonymous callers cannot read drafts |
| Configurable feature | Each supported option value is tested | Image widths list, locale list |
| Default | Behaviour with no option set; tagged `@defaults` | Default content path |

## The config-aware rule

A conformance scenario never hard-codes a default path, width, locale or slug. It reads the host's capabilities (an
admin capabilities endpoint, a CMS capabilities endpoint, the block list shown by the editor) and derives expectations
from them. Example: to check media variants, fetch the capabilities, take the configured width list, and assert that a
variant exists for every width up to the original image width and for none above it. Another host may configure
different widths and the same scenario still holds.
A feature that is disabled in the capabilities is reported as not applicable through `@requires:<capability>`, never as
a pass.

## Reference host and profiles

- The reference host is a minimal app inside the platform: only the platform packages, a generic block set and generic
  seed media. No project code or data.
- Profiles are named configurations (a default, an alternate with different values, a minimal one with optional features
  off) chosen by one env variable. Every conformance scenario must be green under every profile; `@profile:<name>`
  scopes configurable-feature scenarios to the profile that exercises them.

## Coverage matrix

Keep a table of option, value, level, test id for every option of every public config (CMS core, Medusa module,
file provider, storefront routes). Rules:

- Each value is covered at the cheapest level that proves it; e2e only for user-visible cross-app behaviour.
- A new option requires matrix rows and a test for each value, including the unset default.
- A removed or renamed option removes its rows in the same change.

## Project conformance runs

Projects run `@conformance` scenarios against their real app, through a runner target that starts the e2e environment
with the project's apps directory, runs the guard including the effective-environment audit, and filters on the
conformance tag with waivers applied. Project-specific tests live in the project's own tests directory; the platform
suite is not copied.

If a project bypasses an extension point and conformance turns red, either add a platform config option that expresses
the need or waive temporarily. Do not edit the scenario.

## Waivers

A project keeps `conformance.yml` with a version and a list of waivers:

```yaml
version: 1
waivers:
  - id: CONF-AREA-007        # the scenario's stable id
    reason: why the invariant cannot hold yet
    owner: team-or-person    # accountable for removing it
    expires: 2027-01-31      # date; the waiver stops working after it
```

- A waived scenario is skipped with an annotation that shows the reason, owner and expiry.
- Expired, stale (id matches no scenario) or malformed (missing field, bad date, unknown version) is a failure of the
  run, not a warning.
- Waivers are temporary. Extending one is a reviewed change with a new reason.

## Public entry points

Projects import only the public entry points of platform packages (the package `exports`). A lint rule flags deep
imports and a boundary check verifies that every subpath a project uses is exported. A deep import is a conformance
risk because it bypasses the contract.

## Boot-time conflict check

Each platform module that registers routes, jobs, subscribers, blocks, collections or globals checks at boot for
duplicates (a project redefining a platform route, two blocks with one type, two collections with one slug) and fails
with a message naming both owners. This turns silent overrides into immediate errors, and a conformance run covers it
by booting the real app.
