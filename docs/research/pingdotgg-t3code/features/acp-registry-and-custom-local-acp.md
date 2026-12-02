# Feature Trace: ACP Registry, Custom Local ACP Commands & Core ACP Runtime

## Purpose & Trigger

`t3code`'s `acpRegistry` driver (`packages/provider-acp-registry/`) unifies two workflows under a single multi-instance provider:

1. **`source: "registry"`**: Searching, installing, updating, and launching any agent from the official [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) (`binary`, `npx`, or `uvx`).
2. **`source: "local"`**: Registering **any local ACP-speaking executable and literal argument list** (such as `agy-multi acp`, `dsh --profile acp`, or internal wrappers) with zero registry lookups.

Entry points:

- `packages/provider-acp-registry/src/settings.ts:L8-L69`
- `packages/provider-acp-registry/src/server/AcpRegistrySupport.ts:L53-L2418`
- `packages/provider-acp-registry/src/server/driver.ts:L506-L986`
- `packages/provider-acp-registry/src/server/probe.ts:L427-L738`
- `packages/provider-acp/src/server/AcpSessionRuntime.ts:L247-L3021`
- `packages/provider-acp/src/server/mcpOverAcpBridge.ts:L1-L299`

## End-to-End Execution Trace

### A. Official ACP Registry (`source: "registry"`)

1. **Fetch, validate & two-tier cache** — `AcpRegistrySupport.ts:L53-L190,L751-L779,L941-L1204`
   - Fetches `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` (max `1 MiB`, max `512` agents, HTTPS-only without credentials, exact pinned versions required for `npx`/`uvx`). Invalid single entries are dropped without breaking the catalog (`L930-L938`).
   - Cached in memory + atomic disk file `<cacheDir>/acp-registry/registry.json`, serialized by `registrySemaphore(1)`, with stale-cache fallback on network error and automatic index refresh + retry if a cached binary archive returns `download_failed` (`L2264-L2325`).
2. **Distribution resolution (`auto`: `binary` → `npx` → `uvx`)** — `AcpRegistrySupport.ts:L231-L267,L443-L484`
   - Detects OS/arch + Linux `gnu` vs `musl` (`linux-x86_64-musl`, etc.).
   - If `commandPath` override is set on a registry instance, substitutes the executable while retaining the registry entry's `args` and `env` (`L2088-L2113,L2206-L2216`).
3. **Isolated installs under `<toolsDir>/<agentId>/<version>/`** — `AcpRegistrySupport.ts:L620-L663,L1291-L1932`
   - **`binary`**: exclusive `wx` lockfile (5 min stale timeout), streaming SHA-256 verification (1 GiB cap), pre-extract archive path-traversal check (`tar -t*` / `unzip -Z1` rejecting absolute paths, drive letters, `.`, `..`), `realPath` containment before `chmod 0o755`, atomic rename.
   - **`npx`**: installs pinned package into `<toolsDir>/<agentId>/<version>/npm` via `npm install --global <spec> --prefix <root>` (verified with `npm prefix`), caches install receipt JSON; **never runs `npx` ephemerally at launch** (prevents cold downloads and stdout corruption).
   - **`uvx`**: installs via `uv tool install --force <spec>` with `UV_TOOL_DIR` / `UV_TOOL_BIN_DIR` under `<toolsDir>/<agentId>/<version>/python`.
   - Self-unpacking agents (`antigravity-acp`) receive an isolated per-process `TMPDIR` under `<stateDir>/antigravity-tmp/acp-registry` (`L584,L780-L845`).

### B. Custom Local ACP Commands (`source: "local"` — e.g. `agy-multi acp`)

1. **Configuration schema** — `packages/provider-acp-registry/src/settings.ts:L8-L69`, `packages/contracts/src/providerInstance.ts:L79-L88`
   - Stored in `ServerSettings.providerInstances` under any user-chosen `ProviderInstanceId` (`driver: "acpRegistry"`, `supportsMultipleInstances: true`):
     - `source: "local"`
     - `commandPath`: executable name or path (e.g. `"agy-multi"`)
     - `commandArgs`: `string[]` literal args in launch order (e.g. `["acp"]` or `["acp", "--host", "generic"]`)
     - `environment`: plain or secret-vault-backed env vars
     - `customModels`: optional unlisted model IDs
2. **Inspect & resolve (zero registry network traffic)** — `AcpRegistrySupport.ts:L2046-L2071,L2267-L2299`
   - Resolves `commandPath` against merged instance+host `PATH` (converting relative paths to absolute while preserving symlinks).
   - Spawns directly with `shell: false` (no shell expansion, protecting against injection). Explicitly rejects `.cmd`/`.bat` on Windows.
3. **Probing, version & per-model option discovery** — `driver.ts:L475-L478,L506-L608,L781-L986`, `probe.ts:L427-L738`, `learnedModelOptions.ts:L60-L231`
   - Background probe (`AcpRegistryRuntimeCoordinator` preemptable by foreground starts) spawns a disposable `AcpSessionRuntime`, calls `initialize` (recording `agentInfo.version` into `reportedLocalVersion`) and `session/new`, waits up to 5s for late `config_option_update` / `available_commands_update`, deletes the temporary session in a finalizer.
   - Cycles through unlearned visible models in batches of 24 via `setConfigOption(modelOption.id, modelId)` to discover per-model `thought_level`/`thinking` options, restores the original model, and persists results to `<cacheDir>/acp-model-options-<sha256(instanceId)>.json` keyed by a SHA-256 binding of `{ source, agentId, commandPath, commandArgs, distribution }` + agent version.
4. **Auth & launch** — `auth.ts:L70-L414`, `adapter.ts:L140-L351`
   - Supports all 4 ACP auth styles (`agent` RPC, `terminal` PTY, `env_var`, `url` elicitation) persisted per config binding hash.
   - Matches local `commandPath` basename for optional per-CLI quirks (`adapter.ts:L197-L268`), falling back cleanly to the generic ACP v1/v2 adapter for custom wrappers like `agy-multi`.

### C. Core ACP Runtime (`effect-acp`, `AcpSessionRuntime`, `mcpOverAcpBridge`)

1. **Dual ACP v1 / v2 negotiation** — `packages/effect-acp/src/client.ts:L591-L767,L1105-L1310`, `compat.ts:L1-L461`
   - Sends a negotiating `initialize` payload containing both v2 and v1 fields; detects wire generation from response shape (`"info" in response` → v2, else v1) because some agents send `protocolVersion: 2` with v1 shape.
   - Translates `authenticate`/`auth/login`, `loadSession`/v2 `session/resume`, `setSessionConfigOption`, and v2 `prompt` completion (`state_update: idle`).
2. **Strict wire ordering & process-tree containment** — `protocol.ts:L350,L954-L1009`, `AcpSessionRuntime.ts:L247-L1090,L2630-L2968`
   - Single FIFO outgoing queue + `AcpOutgoingQueued` barrier guarantees `session/cancel` never overtakes `session/prompt`.
   - On Linux, isolates child process trees in a delegated `cgroup2` child domain (`cgroup.kill` on teardown) with POSIX `/proc` descendant ledger fallback and Windows `taskkill /T /F`.
3. **Fail-closed path permissions** — `packages/provider-acp/src/server/clientPolicy.ts:L7-L369`
   - Auto-approving workspace edits collects _every_ path from `locations`, `diff`, and `rawInput`, canonicalizes with `realpathSync.native`, and refuses auto-approval on any unknown/unparseable path or >256 paths.
4. **3-tier MCP transport & MCP-over-ACP bridge** — `AcpSessionRuntime.ts:L2378-L2396`, `adapter.ts:L1154-L1311`, `mcpOverAcpBridge.ts:L1-L299`
   - Priority: `mcpCapabilities.acp` (tunneled over ACP `mcp/connect`/`mcp/message`/`mcp/disconnect`) → `mcpCapabilities.http` (Streamable HTTP) → stdio `acp-mcp-bridge` fallback.
   - `mcpOverAcpBridge` serializes only pre-negotiation messages per connection (allowing concurrent post-init tool calls), tracks `mcp-session-id` & `mcp-protocol-version`, caps at 16 connections / 8 MiB messages, and races in-flight HTTP calls against a `stopCalls` signal on interrupt.

```mermaid
sequenceDiagram
  participant User as Operator / Config
  participant Reg as AcpRegistrySupport
  participant Coord as Probe Coordinator
  participant ACP as AcpSessionRuntime (v1/v2)
  participant Bin as Local Cmd (e.g. agy-multi acp)

  User->>Reg: source="local", commandPath="agy-multi", commandArgs=["acp"]
  Reg->>Reg: Resolve on PATH (shell=false, 0 HTTP calls)
  Coord->>ACP: Disposable probe session
  ACP->>Bin: initialize (dual v1/v2) -> session/new
  Bin-->>ACP: agentInfo.version, models, configOptions, authMethods
  ACP->>Bin: Cycle models via setConfigOption -> cache learnedModelOptions
  ACP->>Bin: deleteSession (cleanup)
```

## Key Data Structures & Invariants

- **`AcpRegistrySettings`** (`packages/provider-acp-registry/src/settings.ts:L8-L69`): Unified schema with `source: "registry" | "local"`, `agentId`, `commandPath`, `commandArgs`, `distribution`, `authMethodId`, `customModels`.
- **Config binding hash** (`learnedModelOptions.ts:L69-L106`): SHA-256 of `{ source, agentId, commandPath, commandArgs, distribution }` + agent version ensures cached model/thinking options and auth state invalidate immediately if args or binary change.
- **Zero shell expansion**: `commandArgs` are passed verbatim to `spawn(..., { shell: false })`.

## Edge Cases, Error Paths & Test Evidence

- **Literal args injection defense & zero registry HTTP for `source: "local"`** (`AcpRegistrySupport.test.ts:L253-L470`).
- **Archive traversal, musl detection, concurrent install locking, and binary reservation** (`AcpRegistrySupport.test.ts:L528-L2615`).
- **Per-model thinking-level discovery & DeepSeek `dsh --patch` temp-dir isolation** (`driver.test.ts:L110-L1730`, `AcpRegistryProbe.test.ts:L533-L560`).
- **MCP-over-ACP pre-init serialization & HTTP 503 disconnect retry** (`mcpOverAcpBridge.test.ts:L10-L313`).
- **Prompt/cancel wire ordering & cgroup2 process-tree kill** (`AcpJsonRpcConnection.test.ts:L1-L1728`, `AcpSessionRuntime.processTree.test.ts:L60-L850`).

## Tradeoffs & Coupling

- **What makes this work cleanly**: Treating local custom ACP commands as first-class citizens in the exact same runtime/probe/auth pipeline as Registry agents means `agy-multi acp` gets model discovery, auth, MCP, and permissions for free.
- **What couples it to `t3code`**: Per-agent flavor heuristics in `adapter.ts:L197-L268` match exact basenames (so `agy-multi` runs on the generic ACP path rather than Antigravity's custom flavor unless explicitly matched), and Effect-TS runtime services (`PtyAdapter`, `AgentScope`).

## Evidence vs. Unknowns

- **Observed**: All schemas, caches, security checks, probe logic, MCP bridge behavior, and test coverage cited above at commit `4a77a591`.
- **Inferred**: Running `agy-multi acp` via `source: "local"` works out-of-the-box on the generic ACP path without code edits, and installing `npx`/`uvx` into private prefixes is specifically done to keep stdio NDJSON clean and reproducible.
- **Unknown**: Exact `apps/web` "Add Provider" wizard steps beyond `ProviderSettingsForm.tsx`, and the exact upstream ACP spec SHA used to generate `packages/effect-acp/src/_generated/*.gen.ts`.
