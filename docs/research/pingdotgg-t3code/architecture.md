# Architecture Overview

## Module & Directory Map

| Path                                                            | Responsibility                                                                                                                                         | Key Entry Points                                                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `apps/server/src/provider/builtInDrivers.ts`                    | Authoritative static list of all 10 provider drivers                                                                                                   | `builtInDrivers.ts:L31-L42`                                                                                |
| `apps/server/src/provider/ProviderInstanceRegistryHydration.ts` | Hydrates default + multi-instance provider configs and enforces enterprise managed policy                                                              | `ProviderInstanceRegistryHydration.ts:L55-L128,L202-L213`                                                  |
| `packages/provider-core/src/server/`                            | Shared `ProviderDriver`, `ProviderAdapterV2`, `ProviderHost`, `makeManagedServerProvider` probe/enrichment state machine, and `ProviderLatestVersions` | `driver.ts:L44-L143`, `managedProvider.ts:L96-L754`                                                        |
| `packages/effect-acp/src/`                                      | Strict NDJSON JSON-RPC 2.0 ACP client/agent with dual ACP v1/v2 negotiation and typed errors                                                           | `protocol.ts:L204-L247`, `client.ts:L591-L767`, `compat.ts:L1-L461`                                        |
| `packages/provider-acp/src/server/`                             | Shared ACP runtime lifecycle, Linux cgroup2/POSIX process-tree containment, fail-closed path permissions, and `mcpOverAcpBridge`                       | `AcpSessionRuntime.ts:L247-L1090`, `clientPolicy.ts:L7-L369`, `mcpOverAcpBridge.ts:L1-L299`                |
| `packages/provider-acp-registry/src/`                           | Multi-instance driver for both official ACP Registry (`binary`/`npx`/`uvx`) and custom `source: "local"` ACP commands                                  | `settings.ts:L8-L69`, `AcpRegistrySupport.ts:L53-L2418`, `driver.ts:L506-L986`                             |
| `apps/server/src/provider/Antigravity*.ts`                      | First-class Antigravity driver fetching latest native `agy` CLI releases, managing isolated profiles, OAuth code-login, and ACP sessions               | `antigravityCliRelease.ts:L3-L58`, `AntigravityInstallation.ts:L200-L1495`, `AntigravityAuth.ts:L126-L697` |
| `apps/server/src/provider/Codex*.ts` & `Claude*.ts`             | Native Codex (`codex app-server`) and Claude (`@anthropic-ai/claude-agent-sdk`) drivers + Codex managed installer                                      | `CodexInstallation.ts:L498-L867`, `ClaudeExecutable.ts:L44-L75`                                            |
| `packages/provider-{cursor,opencode,pi,fx,kiro,muse}/`          | Individual built-in harness packages (mix of native SDK/RPC and ACP adapters)                                                                          | Each package's `src/server/driver.ts` & `adapter.ts`                                                       |

## Data & Control Flow

```mermaid
flowchart LR
  Settings["ServerSettings + ManagedPolicy"] --> Hydration["ProviderInstanceRegistryHydration"]
  Hydration --> Drivers["10 Built-in Drivers"]

  subgraph Native["6 Native Protocol Drivers"]
    Codex["codex (app-server RPC)"]
    Claude["claudeAgent (Claude SDK + CLI)"]
    OpenCode["opencode (HTTP REST/SSE SDK)"]
    Cursor["cursor (@cursor/sdk in-process)"]
    Pi["pi (stdio JSONL RPC)"]
    Muse["muse (MSP SDK)"]
  end

  subgraph ACP["4 Shared ACP Drivers (effect-acp + AcpSessionRuntime)"]
    Agy["antigravity (Google Cloud Run agy CLI)"]
    Fx["fx (fx acp)"]
    Kiro["kiro (kiro-cli acp)"]
    Reg["acpRegistry: source=registry (binary/npx/uvx) OR source=local (custom commandPath + commandArgs)"]
  end

  Drivers --> Native
  Drivers --> ACP
  ACP --> MCP["MCP Transport Priority: acp -> http -> stdio bridge"]
```

## Harness Integration Matrix (`observed` at `builtInDrivers.ts:L31-L42`)

| Driver        | Protocol                                  | Provisioning / Discovery Mode                                                                                                                                                      |
| ------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codex`       | Native (`codex app-server`)               | `setupMode: "existing"` (PATH / `binaryPath`) OR `setupMode: "managed"` (prefers compatible PATH first, falls back to `<baseDir>/tools/codex/`)                                    |
| `claudeAgent` | Native (`@anthropic-ai/claude-agent-sdk`) | PATH / `binaryPath` (unwraps Windows `.cmd`/`.ps1` shims in `ClaudeExecutable.ts:L44-L75`)                                                                                         |
| `cursor`      | Native (in-process `@cursor/sdk`)         | No local binary (`canInstall: false`)                                                                                                                                              |
| `opencode`    | Native (HTTP SDK)                         | PATH / `binaryPath` (`opencode serve`) OR external `serverUrl`                                                                                                                     |
| `pi`          | Native (`pi --mode rpc` JSONL)            | PATH / `binaryPath`                                                                                                                                                                |
| `muse`        | Native (`@muse-code/sdk`)                 | PATH / `binaryPath` (`muse serve`)                                                                                                                                                 |
| `antigravity` | **ACP** (`agy acp`)                       | Strict precedence: `binaryPath` override → T3-managed `<baseDir>/tools/antigravity-acp/` (from Google Cloud Run CLI manifest) → PATH `agy`                                         |
| `fx`          | **ACP** (`fx acp`)                        | PATH / `binaryPath`                                                                                                                                                                |
| `kiro`        | **ACP** (`kiro-cli acp`)                  | PATH / `binaryPath`                                                                                                                                                                |
| `acpRegistry` | **ACP** (generic + per-agent quirks)      | `source: "registry"` (`binary` / isolated `npx` / isolated `uvx` + optional `commandPath` override) OR `source: "local"` (arbitrary `commandPath` + `commandArgs`, `shell: false`) |

## Tech Stack & Why Each Key Dependency Exists

- **Effect (`effect` + `@effect/rpc`)** (`packages/effect-acp/package.json`) — Drives structured concurrency (`Scope`, `Semaphore`, `Deferred`, `Ref`), typed error unions, and clean teardown across subprocesses. _Easily replaceable in Animus with standard Bun/TypeScript async primitives + `AbortController`._
- **`@noble/hashes/sha2`** (`AcpRegistrySupport.ts:L1801-L1868`) — Streaming SHA-256 verification of downloaded archives. _Replaceable in Bun with `node:crypto` `createHash`._
- **`proper-lockfile`** (`AntigravityInstallation.ts:L396-L424`) — Cross-process lock around managed binary upgrades. _Replaceable with exclusive `wx` lockfile + stale-age recovery (as `AcpRegistrySupport.ts:L1641-L1666` already does)._
- **Custom `packages/effect-acp`** — Instead of using `@agentclientprotocol/sdk` directly, `t3code` maintains its own dual v1/v2 ACP client (`protocol.ts`, `client.ts`, `compat.ts`) to support ACP v2 preview while falling back to v1 and handling strict FIFO wire ordering.

## State, Config & Boundary Contracts

- **Configuration precedence**: Enterprise `ManagedPolicy` (`locked: true` overrides; `locked: false` provides default, `managedPolicy.ts:L19-L34`) → per-instance user settings in `ServerSettings.providerInstances` (`providerInstance.ts:L79-L88`) → driver defaults.
- **Disk layout**: Managed binaries live under `<baseDir>/tools/<agent>/<version>/`; per-instance isolated profiles live under `<stateDir>/providers/<driver>/<sha256(instanceId)>/`; registry index, package receipts, and learned model options live under `<cacheDir>/acp-registry/` and `<cacheDir>/acp-model-options-*.json`.
- **External boundaries**: All subprocesses spawn with `shell: false` (explicit argv arrays, never shell interpolation); Windows `.cmd`/`.bat` shims are explicitly rejected for local ACP commands (`AcpRegistrySupport.ts:L2046-L2055`) or explicitly unwrapped (`ClaudeExecutable.ts:L44-L75`).

## Standout Patterns Worth Stealing

1. **Unifying Registry ACP and Local Custom ACP in one schema (`source: "registry" | "local"`)** (`packages/provider-acp-registry/src/settings.ts:L8-L69`) — Avoids maintaining two separate ACP runtimes while supporting arbitrary local wrappers like `agy-multi acp`.
2. **Direct upstream CLI channel for Antigravity (`antigravityCliRelease.ts:L3-L58`)** — Tracks Google's latest `agy` CLI releases (`1.5.x+`) with SHA-512 verification rather than getting stuck on the slower-moving ACP Registry `agy_acp_server.par`.
3. **Never running `npx`/`uvx` ephemerally at session launch** (`AcpRegistrySupport.ts:L1291-L1639`) — Installing pinned packages into private prefixes eliminates cold downloads and prevents package-manager stdout banner noise from corrupting NDJSON-RPC stdio streams.
4. **Per-model `configOptions` probing & caching (`learnedModelOptions.ts:L60-L231`)** — Solves the ACP limitation where agents only report `thought_level`/thinking options for the currently active model.
5. **FIFO outgoing queue + `AcpOutgoingQueued` barrier (`protocol.ts:L954-L1009`)** — Prevents `session/cancel` from overtaking an in-flight `session/prompt` on stdio.
