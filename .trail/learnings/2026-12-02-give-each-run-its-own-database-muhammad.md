---
title: Give each Run its own database port
author: Muhammad
date: 2026-12-02
branch: master
id: l-3574828e
scope: repo
status: active
src: agent
touches:
  - ".animus/factory.yaml"
  - docker-compose.yml
  - scripts/setup.ts
---

## Decided

Let Docker allocate a loopback Postgres port for each Run, then persist the resulting database URL in that worktree so setup and later commands use the same database. When the Run's teardown hook executes, remove its disposable Compose project and volume.

## Tried and ruled out

A second Compose project still failed immediately while the developer database occupied port 5432. Using a separate project name isolates container and volume names, so the failure was the fixed host port. Two workspaces completed schema push and seed using separate Docker-assigned ports with the developer database running.

## Watch out

In the code: the engine sets `ANIMUS_RUN_ID` for the workspace hooks and creates the worktree from the Factory's configured base ref. The fix needs to be committed to that ref for new Runs to receive it. `scripts/setup.ts` writes the worktree-local URL to `apps/server/.env.local` so both the server and the DB package load it. Ordinary local setup defaults to port 5432.
