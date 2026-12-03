---
title: ACP session loading replays history before a new Turn
author: Muhammad
date: 2026-12-03
branch: master
id: l-cdefabbd
scope: repo
status: active
src: agent
touches:
  - ".animus/agents/fullstack.yaml"
  - ".animus/agents/pm.yaml"
  - ".animus/agents/retrospective.yaml"
  - ".animus/agents/reviewer.yaml"
  - apps/cli/src/index.ts
  - apps/cli/tests/e2e-factory.test.ts
  - apps/web/src/components/factory-shell/agent-editor-dialog.tsx
  - apps/web/src/components/runs/run-agent-chat-pane.tsx
  - apps/web/src/components/runs/run-gantt-timeline.tsx
  - apps/web/src/lib/animus-client.ts
---

## Decided

Accept ACP session updates as Turn output only after sending session/prompt for the active session. The standard session/load replay belongs to the previous conversation. Counting it again stores duplicate text, thinking, tools, and usage on every resume.

## Tried and ruled out

The affected Run already held the duplicates in SQLite. Treating it as a React-only render glitch would leave the saved transcript, specialist summaries, and token accounting wrong. Comparing text prefixes alone would also risk hiding intentional repeated text.

## Watch out

The older Antigravity trace starts replay with user_message_chunk and ends the batch with a session or configuration update. The web transcript removes that identifiable batch at read time and keeps the stored Run available. Keep text, thoughts, and first tool appearances in event order so an update for an existing tool preserves the text part's identity.

In the code: packages/core/src/runtime/acp-client.ts, apps/web/src/components/runs/run-transcript.ts, apps/cli/tests/e2e-factory.test.ts, and apps/web/tests/runs-detail.test.tsx.
