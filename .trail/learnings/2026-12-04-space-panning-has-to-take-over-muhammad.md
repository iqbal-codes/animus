---
title: Space panning has to take over the drag from workflow nodes
author: Muhammad
date: 2026-12-04
branch: master
id: l-91e36d90
scope: repo
status: active
src: agent
touches:
  - GLOSSARY.md
  - apps/cli/src/daemon/server.ts
  - apps/cli/src/index.ts
  - apps/cli/tests/e2e-workflows.test.ts
  - apps/web/package.json
  - apps/web/src/components/factory-shell/factory-app-shell.tsx
  - apps/web/src/components/runs/run-workflow-tab.tsx
  - apps/web/src/components/workflows/workflow-diagram.tsx
  - apps/web/src/components/workflows/workflow-editor.tsx
  - apps/web/src/components/workflows/workflow-model.ts
---

## Decided

A workflow canvas Space gesture temporarily routes pointer hits to the React Flow pane. The editor scopes Space to its focused canvas and releases the mode on keyup or blur.

In the code: WorkflowEditor in `apps/web/src/components/workflows/workflow-editor.tsx` renders WorkflowCanvas in `apps/web/src/components/workflows/workflow-canvas.tsx`. The browser case in `scripts/test-browser-workflows.ts` starts the pan on the Implement Stage and asserts that only the viewport moves.

## Tried and ruled out

Enabling React Flow's default pan activation key worked on the background but a drag originating on a draggable node kept its node drag handler and nopan behavior. The node's position must stay fixed during Space panning, including when the pointer is over the selection rectangle or a node handle.

## Watch out

Keep keyboard events on text inputs and portal contents scoped to those controls. Test the gesture from a node center as well as the empty pane, since a background-only smoke test misses the node drag conflict.
