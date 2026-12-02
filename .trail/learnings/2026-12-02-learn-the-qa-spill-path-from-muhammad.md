---
title: Learn the QA spill path from the active harness result
author: Muhammad
date: 2026-12-02
branch: master
id: l-86dd36ac
scope: repo
status: active
src: agent
touches:
  - ".animus/agents/fullstack.yaml"
  - ".animus/agents/orchestrator.yaml"
  - ".animus/agents/qa.yaml"
  - ".animus/agents/reviewer.yaml"
  - ".animus/factory.yaml"
  - ".animus/playbooks/bugfix.md"
  - ".animus/playbooks/feature.md"
  - ".animus/playbooks/quick-fix.md"
  - apps/cli/src/client/daemon-client.ts
  - apps/cli/src/daemon/server.ts
---

## Decided

Use the active ACP tool result as evidence for which Antigravity spill directory can be read, because the harness reports its own spill file there. Limit the grant to canonical, fresh paths under the wrapper's spill tree.

## Tried and ruled out

Matching by ACP session ID fails because the Antigravity brain UUID differs. Allowing the whole profile would expose other conversations because the wrapper shares that tree across sessions.

## Watch out

Keep spill grants read-only, scoped to the running Turn. Do not create one from a permission request alone, because the request can name any file.

In the code: `packages/core/src/runtime/acp-client.ts` receives an active session's ACP `tool_call_update` with a `file://` spill path in `rawOutput`. `packages/core/src/permissions/evaluator.ts` checks the canonical directory boundary. The historical paths were under `.agy-multi`.
