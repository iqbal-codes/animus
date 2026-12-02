---
title: Require an explicit outcome before completing a Run
author: Muhammad
date: 2026-12-02
branch: master
id: l-753cba96
scope: repo
status: active
src: agent
touches:
  - packages/core/src/engine/run-engine.ts
  - packages/core/tests/helpers/fake-acp-agent.ts
  - apps/cli/tests/e2e-factory.test.ts
---

## Decided

A Run succeeds when the Orchestrator calls finish_run and passes completion guardrails. For a new Run that ends its first turn after a hard permission denial, allow one follow-up with the same permissions and budget if the Run has no delegations, artifacts, or PR. Ask the Orchestrator to delegate repository inspection to an authorized specialist.

## Tried and ruled out

In the recorded Feature Run, workspace setup succeeded, the Orchestrator selected the Playbook, its shell request was denied, and the harness returned end_turn about 20 ms later. The former success fallback turned that empty result into Completed. The daemon regression reproduced the empty completion and now verifies both recovery and terminal failure after a second uncompleted turn.

## Watch out

In the code: packages/core/src/engine/run-engine.ts records the follow-up in the Run timeline and uses the existing failed status path when an explicit outcome is missing. Preserve the permission or completion guardrail reason for the operator. A Run that has already delegated keeps its recorded work and skips automatic recovery.
