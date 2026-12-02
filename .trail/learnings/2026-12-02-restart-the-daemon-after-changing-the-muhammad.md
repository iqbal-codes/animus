---
title: Restart the daemon after changing the Runs API payloads
author: Muhammad
date: 2026-12-02
branch: master
id: l-e4c5b864
scope: repo
status: active
src: agent
touches:
  - apps/web/tests/factory-shell.test.tsx
  - apps/web/src/lib/animus-client.ts
  - apps/cli/src/index.ts
---

## Decided

The daemon is a long-lived process that keeps its loaded module code until restarted, so
it can serve an older Run inspection payload than the web app expects. The web client now
asserts the inspection shape and reports "restart the daemon" instead of crashing, and
`animus daemon restart` performs stop, wait for the state file, and start.

## Tried and ruled out

Defensive optional chaining everywhere hides the mismatch: the four-tab workspace then
renders without agents or turns and looks empty rather than explaining the version skew.

## Watch out

A crash at `inspection.agents.find` in the Run workspace usually means a stale daemon, not
a null guard bug. Check `/api/v1/runs/:id` for `agents` before editing components. Restart
interrupts in-flight Turns, so check run statuses first.

In the code: `assertRunInspection` in `apps/web/src/lib/animus-client.ts`, the error block in
`apps/web/src/routes/_factory/runs/$runId.tsx`, and `daemon restart` in `apps/cli/src/index.ts`.
