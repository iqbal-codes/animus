---
title: Discover provider models and thinking levels at setup or on explicit sync
author: Muhammad
date: 2026-12-02
branch: master
id: l-ac8d08cb
scope: repo
status: active
src: agent
touches:
  - ".animus/agents/fullstack.yaml"
  - ".animus/agents/qa.yaml"
  - apps/cli/src/daemon/server.ts
  - apps/cli/src/index.ts
  - apps/cli/src/onboarding/setup-wizard.ts
  - apps/web/src/components/factory-shell/factory-app-shell.tsx
  - apps/web/src/components/factory-shell/factory-topbar.tsx
  - apps/web/src/components/factory-shell/user-settings-dialog.tsx
  - apps/web/src/lib/animus-client.ts
  - apps/web/src/lib/animus-queries.ts
---

## Decided

Save provider discovery across daemon restarts because client-side query data disappears when a UI session ends. Registration, installation, and login populate the catalog. The Providers settings action refreshes it, and feature pickers read it passively.

## Tried and ruled out

Per-component query caching still launched adapters when dialogs mounted or model selection changed after a cache miss. It could not share data with another UI session or retain it after restart.

## Watch out

Collect thinking options by switching advertised models in the same disposable ACP session because available options can differ for each model. Keep the provider defaults for adapters that cannot report per-model options. Existing installations may need a first manual sync. Preserve the last catalog if sync fails.

In the code: `packages/core/src/runtime/discovery.ts` persists the catalog. `apps/cli/src/daemon/server.ts` returns it with runtime listings. `apps/cli/tests/provider-discovery.test.ts` verifies that these reads launch no adapters.
