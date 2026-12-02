---
title: Keep host-only helpers out of Factory agent context
author: Muhammad
date: 2026-12-02
branch: master
id: l-4ad23ca5
scope: repo
status: active
src: agent
touches:
  - apps/web/tests/factory-shell.test.tsx
  - packages/core/src/engine/run-engine.ts
  - packages/core/src/permissions/evaluator.ts
  - packages/core/tests/config-and-permissions.test.ts
---

## Decided

Every agent Turn gets a Tooling Boundaries preamble: only the Run Workspace and the
evidence capture directory are readable, and host-only helpers such as the trail CLI,
host MCP servers, and harness home files are unavailable. Inspect with workspace reads
or delegate. Boundary denials tell the model what to do instead.

## Tried and ruled out

Allowing reads of the harness MCP descriptor JSON would let a Run's agent enumerate the
host's MCP servers and defeats `inherit_host_mcps: false`. Broadening Orchestrator
recovery to any denial conflicts with the rule that a Run with delegations must settle
explicitly, so recovery stays limited to the pre-delegation case.

## Watch out

Repository docs are injected verbatim as agent context. A doc section that tells humans
to run a host CLI (`trail ask`, `gh`) will make Factory agents attempt it and get denied.
When a Run fails with "outside Run Workspace and Artifact boundaries", check the
permission events for the tool title before blaming the tool.

In the code: the Tooling Boundaries section in `executeAgentSession`
(`packages/core/src/engine/run-engine.ts`), boundary reasons in
`packages/core/src/permissions/evaluator.ts`, and the regression in
`packages/core/tests/config-and-permissions.test.ts`.
