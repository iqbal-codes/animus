# Rebuild Blueprint: Animus Hybrid ACP Runtime (Registry + Latest Antigravity CLI + Custom Local ACP)

> Clean-room implementation guide derived from [features/local-harness-and-antigravity.md](../features/local-harness-and-antigravity.md) and [features/acp-registry-and-custom-local-acp.md](../features/acp-registry-and-custom-local-acp.md). Describes how to upgrade Animus's `packages/core/src/runtime/` cleanly without copying upstream Effect-TS baggage.

## License & Attribution Check

- **Upstream license**: MIT (`Copyright (c) 2026 T3 Tools Inc.`), trademarks excluded.
- **Safe reuse path**: Implement the clean-room architecture and types from scratch in Animus's TypeScript/Bun codebase (no verbatim code copying, no T3 branding).

## Adopt vs. Drop

| Piece from Upstream (`t3code`)                                                                                                       | Decision     | Why                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3-source unified ACP runtime (`antigravity-cli` direct release + `acp-registry` + `local` custom ACP command)                        | **Adopt**    | Gives Animus the latest `agy` CLI (`1.5.21+`), all 46 official ACP Registry agents, AND arbitrary local commands like `agy-multi acp` under one clean interface.              |
| Literal `command` + `args[]` with `shell: false` for custom local ACP commands                                                       | **Adopt**    | Zero shell-injection risk, clean YAML/CLI UX (`animus runtime add agy-multi --command agy-multi --args acp`).                                                                 |
| Isolated `npx`/`uvx` installs into `~/.animus/runtimes/<id>/<version>/` + pre-extract archive path validation                        | **Adopt**    | Prevents cold-start latency, zip/tar-slip vulnerabilities, and package-manager stdout noise breaking NDJSON-RPC.                                                              |
| Antigravity `--gemini-dir` + `--app-data-dir` + `SSH_CONNECTION` isolation + `AGY_CLI_DISABLE_AUTO_UPDATE=true` + POSIX `0o555` lock | **Adopt**    | Stops `agy` CLI from auto-mutating managed binaries or colliding on OS keyring across isolated profiles.                                                                      |
| Per-model `configOptions` probe cache keyed by config-binding SHA-256                                                                | **Adopt**    | Enables accurate `thinking_level` validation and model/effort pickers for Phase 2 UI.                                                                                         |
| 6 separate non-ACP native protocols (Codex app-server, Claude SDK, Pi JSONL, Muse MSP, Cursor SDK, OpenCode HTTP)                    | **Drop**     | Violates Animus [ADR-0011](../../../adr/0011-animus-managed-acp-runtimes.md); Animus stays 100% ACP-only so one uniform permission/MCP/streaming client powers every harness. |
| Full Effect-TS (`@effect/rpc`, custom `effect-acp`, `proper-lockfile`)                                                               | **Simplify** | Keep Animus lightweight on `@agentclientprotocol/sdk` + Bun + `wx` lockfiles + `AbortController`.                                                                             |

## Minimal Architecture

```mermaid
flowchart TD
  AgentYaml["Agent YAML (harness: antigravity | claude-acp | agy-multi | ...)"] --> Resolver["AcpRuntimeRegistry.resolve(harnessId)"]
  Resolver --> SourceA["1. Custom Local ACP (runtimes.yaml / animus runtime add)\ncommand + args[] + env, shell=false"]
  Resolver --> SourceB["2. Latest Antigravity CLI Channel\nGoogle Cloud Run manifest -> SHA-512 -> ~/.animus/runtimes/antigravity/"]
  Resolver --> SourceC["3. Official ACP Registry\ncdn.agentclientprotocol.com -> binary/npx/uvx -> ~/.animus/runtimes/<id>/"]
  SourceA --> Client["Animus ACP Client (@agentclientprotocol/sdk)"]
  SourceB --> Client
  SourceC --> Client
  Client --> MCP["MCP Factory Tools (Streamable HTTP if supported, else stdio _mcp-bridge)"]
```

### Core Types & Interfaces (Fresh Animus Design)

```ts
export type RuntimeSourceKind = "antigravity-cli" | "acp-registry" | "local";

export interface LocalAcpRuntimeSpec {
  id: string; // e.g. "agy-multi"
  displayName?: string;
  source: "local";
  command: string; // e.g. "agy-multi" or "/abs/path/to/bin"
  args: string[]; // literal argv, e.g. ["acp", "--host", "generic"]
  env?: Record<string, string>;
  thinkingConfigKey?: string; // default "effort" or "reasoning_effort"
}

export interface AntigravityCliManifest {
  version: string; // e.g. "1.5.21"
  url: string; // https://storage.googleapis.com/antigravity-public/antigravity-cli/...
  sha512: string; // 128 hex chars
}
```

## Step-by-Step Build Recipe

1. **Add first-class `local` runtime registration CLI & YAML (`~/.animus/runtimes.yaml`)**
   - Add `animus runtime add <id> --command <cmd> [--arg <arg>...] [--env KEY=VAL]` and `animus runtime remove <id>` writing clean entries to `~/.animus/runtimes.yaml` with `source: "local"`.
   - Resolve `command` via `Bun.which()` / absolute path (rejecting `.cmd`/`.bat` on Windows unless wrapped), spawning strictly with `shell: false`.
   - Immediate win: `animus runtime add agy-multi --command agy-multi --arg acp` makes `harness: agy-multi` usable in any `.animus/agents/*.yaml` immediately!
2. **Add `antigravity-cli` direct latest release channel alongside `antigravity-acp` (Registry)**
   - Keep `antigravity-acp` available from the official ACP Registry if explicitly requested, while pointing the default `antigravity` harness to Google's official CLI manifest (`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${os}_${arch}[_musl].json`).
   - Verify exact GCS URL + SHA-512, validate single-file tar extraction (no tar-slip), run a quick `initialize` verification, set `chmod 0o555` + `AGY_CLI_DISABLE_AUTO_UPDATE=true`, and spawn with `["acp", "--stdio", "--gemini-dir", profileDir, "--app-data-dir", "antigravity-acp"]` + `SSH_CONNECTION` isolation for `oauth-personal`.
3. **Harden ACP Registry archive & package installation**
   - Add pre-extract archive path validation (`tar -tzf` / `unzip -Z1` rejecting `..` and absolute paths) before extracting into `~/.animus/runtimes/`.
   - Add per-agent `wx` install lockfile so concurrent `animus runtime install` calls never race.
4. **Add lightweight ACP probe & model/effort discovery (`animus runtime probe <harness>`)**
   - Spawns a disposable session (`initialize` → `newSession`), inspects `agentInfo.version`, available `models`, `configOptions` (`thought_level` / `effort` / `reasoning_effort`), and `authMethods`, and caches results under `~/.animus/runtimes/probe-cache/<sha256>.json`.

## Gotchas & Invariants to Preserve

- **Never pass absolute paths to `agy --app-data-dir`**: `agy` joins `--app-data-dir` beneath `--gemini-dir` even if absolute; always pass `--gemini-dir <absProfileDir> --app-data-dir antigravity-acp`.
- **Keep `AGY_CLI_DISABLE_AUTO_UPDATE=true` + `0o555` permissions on managed `agy`**: Without it, `agy` may self-update in place and break version pinning/checksums.
- **Do not over-restrict custom ACP binary names**: Unlike `t3code`'s built-in Antigravity driver (which rejects any binary not literally named `agy`/`antigravity`), Animus's `local` ACP source must accept any executable name (`agy-multi`, custom wrappers, scripts) while keeping `shell: false`.
- **Verify `mcpCapabilities.http` dynamically**: `agy_acp_server.par` advertises `mcpCapabilities.http: true`, whereas `agy acp --stdio` (and some local wrappers) rely on stdio MCP—keep Animus's automatic HTTP-or-`_mcp-bridge` fallback!
- **Scrub non-JSON OAuth stdout lines on `agy acp`**: If an agent emits `"Open the following link..."` on stdout during auth, guard the NDJSON reader or surface an explicit auth-required error rather than crashing with an opaque JSON parse error.

## Verification Checklist

- [ ] `animus runtime add agy-multi --command agy-multi --arg acp` registers cleanly in `~/.animus/runtimes.yaml` with `shell: false` and zero network requests.
- [ ] `animus runtime probe agy-multi` completes ACP `initialize` + `newSession` and prints reported `agentInfo.version`, models, and auth status.
- [ ] `animus runtime install antigravity` downloads the latest `agy` CLI from Google's manifest, verifies SHA-512, locks binary permissions (`0o555`), and passes ACP `initialize`.
- [ ] Archive-traversal test rejects `.tar.gz`/`.zip` containing `../escape` before extraction.
- [ ] Live Animus E2E Run succeeds using `harness: agy-multi` (and/or `harness: antigravity`) with isolated git worktree, MCP Factory Tools, and persisted Artifacts.
