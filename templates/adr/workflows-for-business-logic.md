# ADR-{{NNNN}}: Business logic that writes data lives in workflows

**Status:** Proposed
**Supersedes:** — · **Superseded by:** —

## Context
Medusa v2 runs its own commerce operations as workflows (steps with compensation, events, links). Writing through
module services from routes or subscribers skips links, events and rollback, and gives two places where the same rule
is implemented.

## Decision
We will implement every operation that writes data as a workflow with compensating steps. API routes validate input and
run a workflow; subscribers and scheduled jobs run workflows; module services are called only from steps. Reading uses
`query.graph`.

## Consequences
Easier: one implementation per rule, reusable from routes, hooks, jobs and scripts; failures roll back by construction;
core workflows compose with ours through `runAsStep`.
Harder: workflow constructors cannot use ordinary control flow (`transform`, `when` instead); each write needs a step
and a compensation, which is more code than a service call; the default in-memory workflow engine is not for
multi-instance or long-running work.
To revisit when: more than one backend instance runs, or an operation needs long-running or asynchronous steps
(evaluate `workflow-engine-redis` in a new ADR).
