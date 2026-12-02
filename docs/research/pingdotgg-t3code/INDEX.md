# pingdotgg/t3code — Research Dossier

## Snapshot

- **Source**: https://github.com/pingdotgg/t3code
- **Pinned commit**: `4a77a5918e9c13e56e4c6f287e67a57631169684` (`main`, analyzed 2026-12-02)
- **License**: `MIT` (`LICENSE`) — permissive for source code with copyright/license notice; trademarks, branding, and trade dress ("T3 Code") are explicitly excluded (`README.md:108-120`, `TRADEMARK.md`). Clean-room rebuild recommended for Animus.
- **Focus**: How `t3code` integrates local coding-agent harnesses (native vs. ACP), why its Antigravity ACP stays on the latest CLI version instead of the older standalone ACP Registry `antigravity-acp`, and how it supports arbitrary custom local ACP commands (e.g., `agy-multi acp`).

## Mental Model

`t3code` is a local-first, remote-capable Effect-TS control plane for coding agents built around **10 built-in provider drivers** spanning **6 wire protocols** (4 ACP drivers + 6 native/SDK drivers) behind one normalized `ProviderAdapterV2` orchestration interface. Rather than forcing every harness through the official ACP Registry, `t3code` uses a pragmatic split: major harnesses with rich native protocols (`codex`, `claudeAgent`, `opencode`, `cursor`, `pi`, `muse`) speak their native SDK/RPC directly, while **Antigravity** is a first-class ACP driver that bypasses the ACP Registry's older `agy_acp_server.par` and downloads Google's latest native `agy` CLI (`agy acp`) straight from Google's Cloud Run auto-updater manifest (`antigravity-cli-auto-updater-*.run.app/manifests`). For everything else—including third-party ACP agents and user-defined local wrappers such as `agy-multi acp`—`t3code` exposes a single multi-instance `acpRegistry` driver supporting both `source: "registry"` (official ACP Registry `binary`/`npx`/`uvx` into isolated prefixes) and `source: "local"` (`commandPath` + literal `commandArgs`, `shell: false`, no registry network touch).

## Investigation Checklist

| #   | Question                                                                                                                                                   | Status     | Primary Doc                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------- |
| 1   | How does `t3code` integrate local harnesses overall (native vs. ACP, binary discovery precedence, managed installs)?                                       | `answered` | [architecture.md](architecture.md)                                                             |
| 2   | How does `t3code` integrate Antigravity, and why is its ACP version newer than the ACP Registry's `antigravity-acp`?                                       | `answered` | [features/local-harness-and-antigravity.md](features/local-harness-and-antigravity.md)         |
| 3   | How does `t3code` support official ACP Registry agents AND custom local ACP commands (such as `agy-multi acp`)?                                            | `answered` | [features/acp-registry-and-custom-local-acp.md](features/acp-registry-and-custom-local-acp.md) |
| 4   | How should Animus cleanly adopt the best parts (direct latest `agy` CLI channel + official ACP Registry + custom local ACP commands like `agy-multi acp`)? | `answered` | [blueprints/animus-hybrid-acp-runtime.md](blueprints/animus-hybrid-acp-runtime.md)             |

## Dossier Map

- [architecture.md](architecture.md) — 10-driver protocol matrix, 6 provisioning modes, `managedProvider` lifecycle, and standout engineering patterns.
- [evidence-ledger.md](evidence-ledger.md) — 26 `observed`, 5 `inferred`, and 4 `unknown` auditable claims pinned to `4a77a591`.
- **Traced features**
  - [features/local-harness-and-antigravity.md](features/local-harness-and-antigravity.md) — First-class Antigravity `agy acp` integration, Google Cloud Run release channel, SHA-512 & POSIX read-only locking, profile isolation, and OAuth code-login.
  - [features/acp-registry-and-custom-local-acp.md](features/acp-registry-and-custom-local-acp.md) — Official ACP Registry (`binary`/`npx`/`uvx` isolated prefixes), `source: "local"` custom ACP commands, per-model option discovery, ACP v1/v2 negotiation, and MCP-over-ACP bridge.
- **Rebuild blueprints**
  - [blueprints/animus-hybrid-acp-runtime.md](blueprints/animus-hybrid-acp-runtime.md) — Clean-room guide to upgrade Animus's `AcpRuntimeRegistry` with 3 unified sources (`antigravity-cli`, `acp-registry`, and `local` custom ACP commands like `agy-multi acp`).

## Remaining Unknowns

- None for the declared scope. (Minor non-blocking notes in [evidence-ledger.md](evidence-ledger.md): tests were verified statically without running `t3code`'s test suite, and the web "Add Provider" modal wizard UX in `apps/web` was not traced beyond `ProviderSettingsForm.tsx`.)
