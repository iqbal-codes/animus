---
title: Accept every harness prefix when matching built-in Animus MCP tools
author: Muhammad
date: 2026-12-02
branch: master
id: l-018b38c3
scope: repo
status: active
src: agent
touches:
  - apps/web/tests/factory-shell.test.tsx
  - packages/core/src/permissions/evaluator.ts
  - packages/core/tests/config-and-permissions.test.ts
---

## Decided

The strict Orchestrator guard matches built-in Animus MCP tool titles in three forms:
`mcp__animus__<tool>`, `mcp_animus_<tool>` / `Run mcp_animus_<tool>`, and
`animus: <tool>`. Antigravity reports the `Run mcp_animus_<tool>` form.

## Tried and ruled out

Matching only the Claude-style `mcp__animus__` name looked fine in unit tests and with
the fake ACP harness, because that harness calls Animus MCP over HTTP without ACP
permission requests. Real Antigravity sessions denied select_playbook, spawn_agent and
settle_run, so every new Run failed with "Tool is outside the Orchestrator's allowed set".

## Watch out

The fake harness bypasses ACP permissions, so a green e2e suite does not prove real
harness tool titles pass the evaluator. Verify with a small real Run when touching tool
names. Trail itself can be attached as a stdio Factory MCP; it copies the main checkout's
graph into a fresh worktree and refreshes it, so no repo path argument is needed.

In the code: `animusTool` in `packages/core/src/permissions/evaluator.ts`,
`ORCHESTRATOR_MCP_TOOLS`, and the tool-name cases in
`packages/core/tests/config-and-permissions.test.ts`.
