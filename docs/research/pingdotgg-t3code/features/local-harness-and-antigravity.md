# Feature Trace: Local Harness Integration & Google Antigravity (`agy acp`)

## Purpose & Trigger

When a user enables or runs the **Antigravity** provider in `t3code`, `AntigravityDriver` + `AntigravityInstallation` + `AntigravityAuth` resolve/install Google's native `agy` CLI (`1.5.1+`), isolate its profile & credentials, and launch `<executable> acp` over stdio—achieving newer versions and full model access compared to the standalone `antigravity-acp` (`agy_acp_server.par`) published in the official ACP Registry.

Entry points:

- `apps/server/src/provider/Drivers/AntigravityDriver.ts:L99,L183-L192`
- `apps/server/src/provider/AntigravityInstallation.ts:L641-L714,L842-L1267`
- `apps/server/src/provider/antigravityCliRelease.ts:L3-L58`
- `apps/server/src/provider/AntigravityAuth.ts:L341-L684`

## End-to-End Execution Trace

### A. Why `t3code` Gets the Latest Antigravity Version (Instead of ACP Registry `1.5.2`)

1. **ACP Registry exclusion** — `packages/client-runtime/src/providerClients.ts:L61-L67`, `apps/web/src/components/settings/AcpRegistrySearchStep.tsx:L44-L46,L164-L165`
   - `antigravity` claims `acpRegistryAgentIds: ["antigravity-acp"]`, hiding the Registry's standalone `agy_acp_server.par` from the Registry picker.
2. **Legacy `agy_acp_server.par` rejection** — `apps/server/src/provider/AntigravityInstallation.ts:L200,L505-L514,L1480-L1486`
   - Any managed `.install-complete.json` whose executable is not `antigravity` (POSIX) or `agy.exe` (Windows) is rejected as predating the unified Antigravity CLI, prompting a replacement update.
3. **Direct Google Cloud Run CLI release feed** — `apps/server/src/provider/antigravityCliRelease.ts:L3-L58`, `AntigravityInstallation.ts:L1233-L1245`
   - Fetches `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${os}_${arch}[_musl].json`.
   - Validates exact semver, 128-hex-char SHA-512, and GCS URL pattern `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-<digits>/${folder}/cli_${os}_${cpu}[_musl].{tar.gz|exe}`.
4. **Hard minimum version gate** — `apps/server/src/provider/acp/AntigravityAcpSupport.ts:L75-L91`, `AntigravityDriver.ts:L425-L431`, `apps/server/src/provider/model-manifest.json:L80-L89`
   - Refuses any runtime `< 1.5.1` (`OPEN_MODEL_ACCESS_RELEASE`) because `agy acp 1.5.1+` exposes every model to any ACP client rather than allowlisting editors; `model-manifest.json` marks `<1.5.0` broken and recommends `>=1.5.12 <2`.

### B. Managed Installation, Integrity Locking & Binary Precedence

1. **Precedence order (`resolve`)** — `AntigravityInstallation.ts:L641-L714`
   - **1. `binaryPath` override**: tilde-expanded, resolved via `PATH`; must match `/^(?:agy|antigravity)(?:\.(?:exe|cmd|bat))?$/iu` on invoked basename or `realPath` (`L170-L174,L577-L600`). Fails closed with **no fallback** if invalid or named something else (such as `agy-multi`).
   - **2. Managed install**: `<baseDir>/tools/antigravity-acp/<platform>-<arch>/active.json` → `versions/<sha512[0..64]>/antigravity`. Fails closed if modified/corrupt/withdrawn (**no fallback to `PATH`**).
   - **3. System `PATH` lookup**: scans `PATH` for `agy` only when both `binaryPath` and `active.json` are absent.
2. **Download, tar verification & live handshake validation** — `AntigravityInstallation.ts:L748-L818,L842-L1221`
   - Requires `>= 1280 MiB` free disk space, streams download capped at `512 MiB` with incremental SHA-512, validates tar archive contains exactly one regular file named `antigravity`, and runs a live ACP `initialize` probe (`90s` timeout) requiring `agentInfo.name === "Antigravity ACP Server"`, matching version, `loadSession`, `resume`, `auth.logout`, and `oauth-personal`.
3. **Preventing self-update drift** — `AntigravityInstallation.ts:L324-L356,L426-L445,L1076-L1081`, `antigravityAuthSupport.ts:L233-L234`
   - Sets POSIX permissions `0o555` (binary), `0o400` (`.install-complete.json`), `0o500` (version dir), sets `AGY_CLI_DISABLE_AUTO_UPDATE=true`, and rejects symlinks or byte-size drift on startup.
4. **Non-spawning health probe** — `AntigravityDriver.ts:L677-L746`
   - Deliberately skips spawning `agy` during minute-level health checks because the binary is a PyInstaller one-file bundle that unpacks ~1 GB per launch; defers version handshake check to actual session startup.

### C. Profile Isolation, Auth & ACP Session Execution

1. **Per-instance profile & env scrubbing** — `antigravityAuthSupport.ts:L62-L82,L185-L239,L387-L562`
   - Creates `<stateDir>/providers/antigravity/<sha256(instanceId)>/antigravity-acp/settings.json` (`0o700`, never storing API keys), links user `~/.gemini/{config/skills, antigravity-cli/skills, AGENTS.md, GEMINI.md}`, strips 19 ambient Google/Gemini/Electron env vars (`extendEnv: false`), and spawns:
     `<executable> acp --gemini-dir <profile> --app-data-dir antigravity-acp` (relative `--app-data-dir` because `agy` joins it under `--gemini-dir`).
2. **4 Auth methods & SSH keyring trick** — `AntigravityAuth.ts:L341-L684`, `antigravityAuthSupport.ts:L212-L230`, `AntigravityDriver.ts:L563-L635`
   - `oauth-personal`: injects `SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0` so the 1.5 CLI uses per-profile file storage instead of colliding on one OS keyring entry; runs `<executable> acp --gemini-dir <profile> --app-data-dir antigravity-acp --login` (with `DISPLAY`/`WAYLAND_DISPLAY` unset) to print the OAuth URL and accept the pasted code on stdin.
   - `oauth-business`: ACP eager `authenticate({ methodId: "oauth-business" })` with a Node `BROWSER` interceptor capturing the loopback OAuth URL + `antigravityCallback.ts` forwarding remote callbacks.
   - `gemini-api-key` & `agent-platform`: passed via `GEMINI_API_KEY` / `GOOGLE_API_KEY` env or GCP project/location in `settings.json`, followed by eager ACP `authenticate`.
3. **MCP, model/thinking probing & permissions** — `AntigravityAdapterV2.ts:L169-L241`, `AntigravityAcpSupport.ts:L93-L347`, `AntigravityDriver.ts:L501-L665`
   - Appends system prompts via `session/new` `_meta.antigravity.systemPrompt.append`.
   - Uses `mcpOverHttp: true` + `deferMcpTools: "proxy"` because Antigravity freezes its toolbox per turn.
   - Translates `yolo`/`auto_edit` to `"default"` for `runtime.setMode` (since `agy` rejects those mode IDs) and enforces policy in `antigravityPermissionDisposition`.
   - Cycles models during catalog refresh (`publishCatalog`) via `runtime.setModel()` to collect each model's `thought_level` options.

```mermaid
sequenceDiagram
  participant Driver as AntigravityDriver
  participant Inst as AntigravityInstallation
  participant GCS as Google Cloud Run + GCS
  participant Agy as agy acp (stdio)

  Driver->>Inst: resolve() (override -> managed -> PATH)
  opt User triggers install / update
    Inst->>GCS: GET /manifests/linux_amd64.json
    GCS-->>Inst: { version, url, sha512 }
    Inst->>GCS: Stream cli_linux_amd64.tar.gz + verify SHA-512
    Inst->>Agy: validate() -> ACP initialize
    Inst->>Inst: chmod 0555/0500 + atomic active.json
  end
  Driver->>Agy: spawn agy acp --gemini-dir <profile> --app-data-dir antigravity-acp
  Driver->>Agy: initialize -> eager authenticate -> newSession (HTTP MCP + _meta.systemPrompt)
```

## Key Data Structures & Invariants

- **`isAntigravityCli`** (`AntigravityInstallation.ts:L170-L174`): `/^(?:agy|antigravity)(?:\.(?:exe|cmd|bat))?$/iu` — blocks custom-named wrappers like `agy-multi` on the built-in Antigravity driver (use `acpRegistry` `source: "local"` instead).
- **Release leases** (`AntigravityInstallation.ts:L222,L716-L736`): active sessions hold refcounted leases on their version directory so concurrent updates or pruning never delete a running binary.
- **No silent downgrade** (`AntigravityInstallation.ts:L1256-L1330`): only allows replacing an installed version with an older release if the installed version is marked `"withdrawn"` in `ModelManifest`.

## Edge Cases, Error Paths & Test Evidence

- **16 KiB arm64 Linux page-size & IPv6 failures** (`AntigravityInstallation.ts:L65-L66,L810-L816`; test: `AntigravityInstallation.test.ts:L684-L715`) — maps raw PyInstaller/Go stderr signatures into actionable diagnostics.
- **Legacy `1.4.5` `agy_acp_server.par` rejection & upgrade** (`AntigravityInstallation.test.ts:L268-L372`).
- **Tar slip, ENOSPC rollback, chmod lock & disk mutation detection** (`AntigravityInstallation.test.ts:L375-L999,L1349-L1600`).
- **Multi-client OAuth privacy & env scrubbing** (`antigravityAuthSupport.test.ts:L49-L756`, `AntigravityAuth.test.ts:L175-L300`).

## Tradeoffs & Coupling

- **What makes this work cleanly**: Going straight to Google's official CLI manifest gives instant access to `1.5.x+` features (`open model access`, prompt steering, `--login` code flow) and isolates every account profile cleanly via `--gemini-dir` + `SSH_CONNECTION`.
- **What couples it to `t3code`**: Heavy Effect-TS layer wiring, `ModelManifest` compatibility policy, and Electron/T3-specific browser-helper interception.

## Evidence vs. Unknowns

- **Observed**: All manifest URLs, binary rules, spawn flags, env vars, auth flows, and tests cited above at commit `4a77a591`.
- **Inferred**: Moving off `agy_acp_server.par` to Google's CLI auto-updater channel was driven by the `1.5.1` open-model-access and `1.5.0` prompt-steering releases lagging in the ACP Registry.
- **Unknown**: Live version currently returned by the Cloud Run endpoint was not queried over the network during this static trace (though `agy` v1.5.21 was independently observed installed on the host machine earlier).
