---
title: Keep node measurements when dragging on the workflow canvas
author: Muhammad
date: 2026-12-03
branch: master
id: l-fb7d1e27
scope: repo
status: active
src: agent
touches:
  - apps/cli/src/daemon/server.ts
  - apps/cli/src/index.ts
  - apps/cli/tests/e2e-workflows.test.ts
  - apps/web/package.json
  - apps/web/src/components/factory-shell/factory-app-shell.tsx
  - apps/web/src/components/runs/run-workflow-tab.tsx
  - apps/web/src/components/workflows/workflow-diagram.tsx
  - apps/web/src/components/workflows/workflow-editor.tsx
  - apps/web/src/components/workflows/workflow-model.ts
  - apps/web/src/components/workflows/workflow-simulator-panel.tsx
---

## Decided

Apply React Flow's dimension and position changes to the current controlled nodes. React Flow 13 hides a node when its dimensions are unavailable. Rebuilding every node object from the Workflow projection on a drag frame discarded those dimensions and made the graph blink.

In the code: `WorkflowEditor` in `apps/web/src/components/workflows/workflow-editor.tsx` renders the canvas. `apps/web/src/components/workflows/workflow-canvas.tsx` uses `NodeChangeset.applyTo` for layout changes in `WorkflowCanvasInner`, carries measurements across Workflow projection updates, and persists settled positions in one write.

## Tried and ruled out

Reducing the viewport subscription alone cannot fix nodes becoming hidden. A browser check dragging the trigger at the left edge also observed legitimate viewport movement from React Flow's automatic edge panning.

## Watch out

Use a stage away from the viewport edge for browser assertions about a stationary viewport during node dragging. Chromium's Control-modified wheel event exercises React Flow's trackpad pinch path, while an ordinary wheel event with both deltas exercises two-axis trackpad panning. See `scripts/test-browser-workflows.ts`.
