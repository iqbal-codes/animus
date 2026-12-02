---
title: "Treat external PR closure as an unverified disposition, not a settled outcome"
author: Muhammad
date: 2026-12-02
branch: master
id: l-5ec017e8
scope: repo
status: active
src: agent
touches:
  - apps/web/tests/factory-shell.test.tsx
  - packages/core/src/engine/run-engine.ts
  - packages/core/src/triggers/pr-watch.ts
---

## Decided

When GitHub merges or closes a Run's PR, settle the Run but record a separate
`settlementDisposition` (`pr_merged` | `pr_closed`) instead of the `verified` default.
Record missing verification and any GitHub events that arrived with the close in the
settlement summary and a `pr_closed_unverified` event, and surface the disposition in
the Run metadata tab. Hard guards on agent and operator settlement stay as they are.

## Tried and ruled out

Skipping settlement on external close leaves an `open` Run nobody can advance, which the
review flagged as a dead end. Treating the close as equivalent to `settle_run` would
claim the verification rules passed when they may never have run.

## Watch out

The PR Watch cursor must only advance after `applyPullRequestUpdate` accepts a snapshot.
Advancing it while the Run waits for the operator silently drops the feedback event. See
`accepted` in the return type, and keep closed PRs pollable so a later reopen is seen.

In the code: `recordSettlement` and `applyPullRequestUpdate` in
`packages/core/src/engine/run-engine.ts`, `packages/core/src/triggers/pr-watch.ts`, and the
settlement row in `packages/core/src/components/runs/run-metadata-tab.tsx`.
