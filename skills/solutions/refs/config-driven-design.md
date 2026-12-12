---
topic: config-driven-design
medusa: ">=2.0.0"
---
# Core logic + configuration (data) driven design

## When

Any design or plan that turns a client requirement into behaviour: a new mode, environment, channel, market, domain
layout, provider, per-client variant. Check it before choosing an extension point and again in review.

## Decision

Build one small generic core; let configuration and data choose its behaviour. A requirement becomes a value (env,
module option, data row), not a code path.

Smells that a requirement was translated literally into code:

- a branch on a mode, environment, client or market name (`if (mode === "e2e")`, `NODE_ENV === "test"` deciding
  behaviour, `if (store === "x")`);
- a per-variant copy of a file, service, compose file, nginx config or seed script that differs only in values;
- a special case for one record or one client inside generic logic;
- a second code path for something that differs only in a number, a URL, a name or a list.

Checklist (design and review):

1. Is a client requirement translated into a code branch where a config value or a data row would do?
2. Do the variants run the same code, the same service definitions and the same URLs/ports scheme, differing only in
   values? (Twelve-Factor: dev/prod parity, config in the environment.)
3. Where does each value live, who owns it, and is it validated at startup (fail fast on a missing or bad value)?
4. Is the decision made in one place and passed in, not re-derived from a mode name at each use?
5. Limits (below): is this configurability actually needed now?

## Recipe (Medusa)

- Deploy-varying values (URLs, credentials, hosts, ports, which container/app set runs): env files, read in
  `medusa-config.ts` (`loadEnv`) and passed down. Docs: Environment Variables.
- Behaviour of a custom module or provider: module `options` in `medusa-config.ts`, received as the main service's
  second constructor argument and by loaders; validate them in a loader so a bad value fails at startup. Docs: Module
  Options.
- Swappable implementations (payment, fulfillment, file, notification): a provider registered by configuration, not an
  `if` choosing a vendor. Docs: the provider integration guides.
- Business variants that merchants change (regions, sales channels, price lists, store settings): data in Medusa's own
  modules, not constants in code.
- Infrastructure variants (compose, nginx, CI): one template rendered from values; the compose project and app set are
  values in the env file, not separate files per mode.

## Worked example (e2e environment)

Before: the e2e environment had its own compose file, its own port plan, its own nginx container, its own env assembly,
and mode checks in code. After: e2e is an ordinary mode. dev, prod and e2e run the same source, URLs, ports scheme and
service definitions. Which container set (compose project) and which app set run is a value in the env files; dev and
prod point at the same set by configuration, e2e at another. Code never branches on the mode. Likewise "two domains vs
one domain" became one nginx render driven by two configured URLs (equal or different), not two code paths.

## Limits (when NOT to make it configurable)

- One known variant and no second in sight: hard-code it (YAGNI). Extract the value when the second variant arrives.
- No owner: a setting nobody sets, documents or monitors is dead weight; every value needs an owner and a default.
- Config that encodes logic (conditions, expressions, ordering rules in YAML/JSON) is code without types, tests or
  review; past that point write code (the "configuration complexity clock").
- Untested combinations: every value a test does not exercise is an untested branch. Test the configurations you ship,
  not the cartesian product; keep the number of switches small and remove temporary toggles (Fowler).
- Configuration is for what varies between deploys or tenants. Internal wiring (routes, module registration) is code.

## Gotchas

- Moving a mode check from code into a config value named after the mode (`IS_E2E=true`) changes nothing; the value
  must describe the thing that differs (a URL, a project name, a provider id).
- `NODE_ENV` selects which `.env` file `loadEnv` reads; it must not also select behaviour in code.

## Official pointers

- Medusa Module Options: https://docs.medusajs.com/learn/fundamentals/modules/options (documentation)
- Medusa Environment Variables: https://docs.medusajs.com/learn/fundamentals/environment-variables (documentation)
- Twelve-Factor III Config: https://12factor.net/config (methodology) and X Dev/prod parity:
  https://12factor.net/dev-prod-parity
- E. S. Raymond, The Art of Unix Programming, Rules of Representation and Separation:
  http://www.catb.org/esr/writings/taoup/html/ch01s06.html (opinion)
- M. Fowler / P. Hodgson, Feature Toggles: https://martinfowler.com/articles/feature-toggles.html (opinion; toggle cost,
  decision points, testing combinations)
- M. Hadlow, The Configuration Complexity Clock:
  https://mikehadlow.blogspot.com/2012/05/configuration-complexity-clock.html (opinion; the limit)
