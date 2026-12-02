---
title: "Pin a Run's base commit so merged branches keep their diff"
author: Muhammad
date: 2026-12-02
branch: master
id: l-8e04339b
scope: repo
status: active
src: agent
touches:
  - apps/web/tests/factory-shell.test.tsx
  - packages/core/src/workspace/worktree.ts
  - packages/core/src/engine/run-engine.ts
---

## Decided

Record `runs.base_commit` when the worktree is provisioned and resolve diffs, changed
files, guardrails, and `hasBranchCommits` against it. Fall back to the oldest HEAD reflog
entry when the merge base equals HEAD, so a Run whose branch landed on the default branch
still shows its own changes.

## Tried and ruled out

Resolving the live default branch works until the feature branch is merged, then the merge
base is HEAD and the Run's diff is empty. A historical Run clicked in the browser diffed
empty for exactly this reason.

## Watch out

`baseCommit` may be absent on Runs created before this column existed; always pass it as
optional and let `diffBaseRef` fall back. Run `vp run db:push` after pulling.

In the code: `pinBaseCommit`, `resolveRecordedBase`, and `diffBaseRef` in
`packages/core/src/workspace/worktree.ts`; `ensureWorkspace` in
`packages/core/src/engine/run-engine.ts`.
