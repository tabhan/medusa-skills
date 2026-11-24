# ADR-{{NNNN}}: Test the backend with Jest and Medusa's test runners on a real Postgres

**Status:** Proposed
**Supersedes:** — · **Superseded by:** —

## Context
The SDLC test-layer playbooks name no test framework and require the project's ADRs to pick one. Medusa ships
`@medusajs/test-utils`, which boots the full application (or one module) against a throwaway Postgres database, and the
starter already wires Jest scripts for it.

## Decision
We will test the backend with Jest and `@medusajs/test-utils`: `medusaIntegrationTestRunner` for routes, workflows,
hooks, links and subscribers under `integration-tests/http/`; `moduleIntegrationTestRunner` for custom modules under
`src/modules/<module>/__tests__/`; plain Jest unit tests as `src/**/__tests__/*.unit.spec.ts`. All run through the
`test:unit`, `test:integration:modules` and `test:integration:http` package scripts against a real Postgres.

## Consequences
Easier: tests exercise the real container, links and workflows with per-test database isolation; no extra container
tooling.
Harder: a Postgres server is required locally and in CI; suites run serially and boot slowly; where this ADR overrides
the playbooks `dev/integration.md` and `dev/api.md`, it wins: the runner starts the app on a local port and uses its own
database lifecycle instead of Testcontainers or a socket-free injector.
To revisit when: the HTTP and module suites together exceed 10 minutes in CI.
