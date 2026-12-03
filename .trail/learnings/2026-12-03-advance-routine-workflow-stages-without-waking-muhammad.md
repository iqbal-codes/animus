---
title: Advance routine Workflow Stages without waking the Orchestrator
author: Muhammad
date: 2026-12-03
branch: docs/deterministic-workflows
id: l-e6d4778a
scope: repo
status: active
src: agent
touches:
  - GLOSSARY.md
  - docs/adr/0012-playbook-guided-orchestration-with-guardrails.md
  - packages/core/src/engine/run-engine.ts
  - packages/core/src/engine/session-coordinator.ts
---

## Decided

The Orchestrator selects an optional Workflow at intake. The Run Engine advances Stages because their transitions can be determined from declared outcomes and validated evidence. When a human decision is needed, the engine pauses the Workflow and wakes the Orchestrator because it owns the Escalation presented in Runs. The engine resumes the same Run after the operator replies. An explicit terminal success and the Factory Guardrails govern completion.

## Tried and ruled out

Advisory Playbooks rely on the Orchestrator to process specialist completions, which opens a model Turn between stages and repeats context. Keep direct Agent delegation available because a mandatory Workflow would send small changes through extra stages.

## Watch out

Persist the selected definition and the outcome evidence used for each transition because configuration and Artifacts can change after a decision. Turn completion and delivery success are independent signals. Check for workspace or PR changes before retrying an interrupted writer because its side effects can precede the recorded outcome. A Workflow can ask for a decision at its own fix threshold. An approved attempt must fit the Factory hard cap.

In the code: ADR 0013 records the target model. The current wake and delivery behavior is in packages/core/src/engine/run-engine.ts and packages/core/src/engine/session-coordinator.ts.
