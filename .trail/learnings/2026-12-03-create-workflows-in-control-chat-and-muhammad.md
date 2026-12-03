---
title: Create Workflows in Control Chat and run delivery Actions directly
author: Muhammad
date: 2026-12-03
branch: docs/deterministic-workflows
id: l-2e580b9c
scope: repo
status: active
src: agent
touches:
  - GLOSSARY.md
  - docs/adr/0013-execute-optional-workflows-in-the-run-engine.md
  - packages/core/src/engine/control-chat.ts
  - packages/core/src/delivery/github-delivery.ts
---

## Decided

A Workflow can contain Agent Stages and Action Stages. The Run Engine executes built-in Actions such as publishing a PR and waiting for CI because their inputs and outcomes are defined by the operation. Control Chat and the editor use the same Workflow definition and validation so an operator can create, revise, or save a complete Workflow through a conversation.

## Tried and ruled out

Attaching delivery operations solely to an Agent Stage couples CI waits and PR writes to the Agent Turn. A dedicated Action Stage exposes its own progress and transitions because the operation can complete, wait, or fail independently of the Agent's work.

## Watch out

Wait for CI is bound to the supplied PR head SHA because a passing result for a previous commit says nothing about the new head. A draft remains editable in chat and the editor. An explicit create-and-save request validates and writes the same YAML used by the editor because both paths share one definition.

In the code: docs/adr/0013-execute-optional-workflows-in-the-run-engine.md records the authoring and Action decisions. The Control Chat tool boundary is in packages/core/src/engine/control-chat.ts. Existing delivery operations are in packages/core/src/delivery/github-delivery.ts.
