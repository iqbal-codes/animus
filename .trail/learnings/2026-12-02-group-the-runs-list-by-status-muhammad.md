---
title: Group the Runs list by status and show agent sessions in each Run
author: Muhammad
date: 2026-12-02
branch: master
id: l-cb90c1a0
scope: repo
status: active
src: agent
touches:
  - apps/web/src/routes/_factory/runs/index.tsx
  - apps/web/src/routes/_factory/runs/$runId.tsx
---

## Decided

Group the Runs list by operational status so an operator sees each Run once and can find blocked work at the top. Show the number of delegations in the list when available and keep agent names and session state in the Run inspector.

## Tried and ruled out

Workflow stage groups would imply a fixed execution sequence. Grouping by agent would duplicate Runs with multiple delegates or force the UI to pick a representative agent while work is concurrent.

## Watch out

A delegation count measures delegations, not distinct agents. The Runs list payload exposes the count; agent sessions are loaded in Run details. Keep new or unknown statuses visible via the Other runs group.

In the code: apps/web/src/routes/_factory/runs/index.tsx and apps/web/src/routes/_factory/runs/$runId.tsx.
