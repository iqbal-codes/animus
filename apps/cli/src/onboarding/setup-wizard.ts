import { resolve } from "node:path";
import * as p from "@clack/prompts";
import {
  AcpRuntimeRegistry,
  authenticateAcpRuntime,
  CredentialStore,
  ensureAnimusDirs,
  getSystemdServiceStatus,
  inspectHostEnvironment,
  installSystemdUserService,
  readAcpDiscovery,
  resolveAnimusPaths,
  syncAcpDiscovery,
  UserConfigStore,
  type MergePolicyMode,
} from "@animus/core";
import { ensureDaemonClient } from "../client/daemon-client.ts";

export interface SetupWizardOptions {
  yes?: boolean;
  installSystemd?: boolean;
  noSystemd?: boolean;
  homeDir?: string;
  cliEntryPath: string;
}

function unwrapPrompt<T>(value: T | symbol): T {
  if (p.isCancel(value)) {
    p.cancel("Onboarding cancelled.");
    process.exit(0);
  }
  return value;
}

export async function runUserSetupWizard(options: SetupWizardOptions): Promise<void> {
  const paths = resolveAnimusPaths(options.homeDir);
  ensureAnimusDirs(paths);

  const userConfigStore = new UserConfigStore(paths.userConfigPath);
  const currentConfig = userConfigStore.load();
  const credentials = new CredentialStore(paths.credentialsPath);
  const registry = new AcpRuntimeRegistry(paths.runtimesDir, paths.runtimesManifestPath);
  const interactive = !options.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (interactive) {
    p.intro("Animus · User-Level Onboarding (~/.animus)");
  } else {
    console.log("Animus · User-Level Onboarding (non-interactive)");
  }

  // 1. Preflight Environment Check
  const host = inspectHostEnvironment();
  const preflightLines = [
    `git:      ${host.git.available ? `ok (${host.git.version})` : "MISSING (required for Run Workspaces)"}`,
    `gh CLI:   ${host.gh.available ? `${host.gh.authenticated ? "authenticated" : "installed, not logged in"} (${host.gh.version})` : "not installed (optional for GitHub PRs/merge)"}`,
    `bun:      ${host.bun.available ? `ok (${host.bun.version})` : "not found"}`,
    `systemd:  ${host.systemdUser.available ? "user session available" : (host.systemdUser.reason ?? "unavailable")}`,
    `local ACP detected: ${host.localAcpCandidates.map((c) => `${c.id} (${c.command} ${c.args.join(" ")})`).join(", ") || "(none)"}`,
  ];

  if (interactive) {
    p.note(preflightLines.join("\n"), "Host Environment Preflight");
  } else {
    console.log(preflightLines.join("\n"));
  }

  if (!host.git.available) {
    const msg = "git is required by Animus to provision isolated Run Workspaces.";
    if (interactive) p.log.error(msg);
    else console.error(msg);
  }

  // 2. ACP Runtime Setup (local auto-detected + direct Antigravity + Official ACP Registry)
  let installed = registry.listInstalledOnly();
  const configured = new Set<string>();

  function syncProvider(harnessId: string) {
    return syncAcpDiscovery({
      registry,
      harnessId,
      cwd: process.cwd(),
      profileDir: resolve(paths.homeDir, "profiles", harnessId),
      env: credentials.getAllResolved(),
    });
  }

  if (!interactive) {
    if (installed.length === 0 && host.localAcpCandidates.length > 0) {
      const first = host.localAcpCandidates[0]!;
      registry.addLocalRuntime({
        id: first.id,
        displayName: first.displayName,
        command: first.command,
        args: first.args,
      });
      configured.add(first.id);
      console.log(
        `Registered local ACP runtime "${first.id}" (${first.command} ${first.args.join(" ")}).`,
      );
      installed = registry.listInstalledOnly();
    }
  } else {
    const setupChoices: Array<{ value: string; label: string; hint?: string }> = [];
    for (const cand of host.localAcpCandidates) {
      const already = installed.some((r) => r.id === cand.id);
      setupChoices.push({
        value: `local:${cand.id}`,
        label: `Register local ACP: ${cand.id}`,
        hint: already ? "already registered" : `${cand.command} ${cand.args.join(" ")}`,
      });
    }
    setupChoices.push(
      {
        value: "install:antigravity",
        label: "Install latest Antigravity CLI (Google direct channel)",
        hint: "isolated profile, latest agy acp",
      },
      {
        value: "install:claude-acp",
        label: "Install Claude Agent ACP (Official ACP Registry)",
        hint: "npx @agentclientprotocol/claude-agent-acp",
      },
      {
        value: "install:codex-acp",
        label: "Install Codex ACP (Official ACP Registry)",
        hint: "official ACP binary",
      },
      {
        value: "install:opencode",
        label: "Install OpenCode ACP (Official ACP Registry)",
        hint: "official ACP binary",
      },
      {
        value: "custom-local",
        label: "Register a custom local ACP command...",
        hint: "manual command + args",
      },
    );

    const shouldConfigureRuntimes =
      installed.length === 0
        ? true
        : unwrapPrompt(
            await p.confirm({
              message: `Found ${installed.length} installed ACP runtime(s) (${installed.map((r) => r.id).join(", ")}). Add or install another runtime?`,
              initialValue: false,
            }),
          );

    if (shouldConfigureRuntimes) {
      const selectedActions = unwrapPrompt(
        await p.multiselect({
          message: "Select ACP runtime(s) to register or install:",
          options: setupChoices,
          required: installed.length === 0,
        }),
      );

      for (const action of selectedActions) {
        if (action.startsWith("local:")) {
          const candId = action.slice("local:".length);
          const cand = host.localAcpCandidates.find((c) => c.id === candId);
          if (cand) {
            registry.addLocalRuntime({
              id: cand.id,
              displayName: cand.displayName,
              command: cand.command,
              args: cand.args,
            });
            configured.add(cand.id);
            p.log.success(`Registered local ACP runtime "${cand.id}".`);
          }
        } else if (action === "custom-local") {
          const customId = unwrapPrompt(
            await p.text({
              message: "Runtime ID (lowercase slug, e.g. my-acp):",
              validate: (v) =>
                /^[a-z0-9][a-z0-9-_]*$/.test(v.trim())
                  ? undefined
                  : "Use lowercase letters, digits, '-' or '_'",
            }),
          ).trim();
          const customCmd = unwrapPrompt(
            await p.text({
              message: "Command executable (e.g. agy-multi):",
              validate: (v) => (v.trim().length > 0 ? undefined : "Command is required"),
            }),
          ).trim();
          const customArgsRaw = unwrapPrompt(
            await p.text({
              message: "Arguments (space-separated, e.g. acp):",
              initialValue: "acp",
            }),
          ).trim();
          registry.addLocalRuntime({
            id: customId,
            command: customCmd,
            args: customArgsRaw ? customArgsRaw.split(/\s+/) : [],
          });
          configured.add(customId);
          p.log.success(`Registered custom local ACP runtime "${customId}".`);
        } else if (action.startsWith("install:")) {
          const runtimeId = action.slice("install:".length);
          const spin = p.spinner();
          spin.start(`Installing ACP runtime "${runtimeId}"...`);
          try {
            const info = await registry.installRuntime(runtimeId);
            configured.add(info.id);
            spin.stop(`Installed "${info.id}" (${info.version ?? "latest"}).`);
          } catch (error) {
            spin.stop(
              `Failed to install "${runtimeId}": ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
      installed = registry.listInstalledOnly();
    }
  }

  // 3. Probe primary runtime & pick default Orchestrator / Worker harness & models
  let orchestratorHarness = currentConfig.defaults.orchestrator_harness;
  let orchestratorModel = currentConfig.defaults.orchestrator_model;
  let workerHarness = currentConfig.defaults.worker_harness;
  let workerModel = currentConfig.defaults.worker_model;
  let mergeMode: MergePolicyMode = currentConfig.defaults.merge_mode;

  if (installed.length > 0) {
    if (!installed.some((r) => r.id === orchestratorHarness)) {
      orchestratorHarness = installed[0]!.id;
    }
    if (!installed.some((r) => r.id === workerHarness)) {
      workerHarness = installed[0]!.id;
    }

    if (interactive) {
      orchestratorHarness = unwrapPrompt(
        await p.select({
          message: "Default Harness for Orchestrator:",
          options: installed.map((r) => ({
            value: r.id,
            label: `${r.id} (${r.displayName})`,
            hint: r.source,
          })),
          initialValue: orchestratorHarness,
        }),
      );

      workerHarness = unwrapPrompt(
        await p.select({
          message: "Default Harness for Workers (PM, QA, Developer, Reviewer):",
          options: installed.map((r) => ({
            value: r.id,
            label: `${r.id} (${r.displayName})`,
            hint: r.source,
          })),
          initialValue: workerHarness,
        }),
      );

      const probedModels = new Map<string, Array<{ id: string; name: string }>>();
      for (const harnessId of new Set([...configured, orchestratorHarness, workerHarness])) {
        const spin = p.spinner();
        spin.start(`Checking "${harnessId}" capabilities & available models...`);
        try {
          const runtime = registry.getRuntimeInfo(harnessId);
          const saved = configured.has(harnessId) ? undefined : readAcpDiscovery(registry, runtime);
          const probe = saved ?? (await syncProvider(harnessId));

          if (probe.authenticated) {
            spin.stop(
              `Probed "${harnessId}": ${probe.agentInfo?.name ?? harnessId} ${probe.agentInfo?.version ?? ""} (${probe.models.length} model(s))`,
            );
            probedModels.set(harnessId, probe.models);
          } else {
            spin.stop(
              `"${harnessId}" requires authentication (${probe.authError ?? "not signed in"}).`,
            );
            const doAuth = unwrapPrompt(
              await p.confirm({
                message: `Authenticate "${harnessId}" now?`,
                initialValue: true,
              }),
            );
            if (doAuth) {
              try {
                const authRes = await authenticateAcpRuntime({
                  registry,
                  harnessId,
                  profileDir: resolve(paths.homeDir, "profiles", harnessId),
                  env: credentials.getAllResolved(),
                });
                p.log.success(`Authenticated "${harnessId}" via method "${authRes.methodId}".`);
                const reProbe = await syncProvider(harnessId);
                if (reProbe.authenticated) probedModels.set(harnessId, reProbe.models);
              } catch (authErr) {
                p.log.warn(authErr instanceof Error ? authErr.message : String(authErr));
              }
            }
          }
        } catch (probeErr) {
          spin.stop(
            `Probe warning for "${harnessId}": ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`,
          );
        }
      }

      const pickModel = async (
        label: string,
        harnessId: string,
        fallback: string,
      ): Promise<string> => {
        const models = probedModels.get(harnessId) ?? [];
        if (models.length > 0) {
          const preferred =
            models.find((m) => m.id === fallback)?.id ??
            models.find((m) => m.id.includes(fallback))?.id ??
            models[0]!.id;
          const choice = unwrapPrompt(
            await p.select({
              message: label,
              options: [
                ...models.map((m) => ({
                  value: m.id,
                  label: m.name && m.name !== m.id ? `${m.id} (${m.name})` : m.id,
                })),
                { value: "__custom__", label: "Enter custom model ID..." },
              ],
              initialValue: preferred,
            }),
          );
          if (choice !== "__custom__") return choice;
        }
        return unwrapPrompt(
          await p.text({
            message: `${label} (model ID):`,
            initialValue: fallback,
          }),
        ).trim();
      };

      orchestratorModel = await pickModel(
        "Default Orchestrator model:",
        orchestratorHarness,
        orchestratorModel,
      );
      workerModel = await pickModel("Default Worker model:", workerHarness, workerModel);

      mergeMode = unwrapPrompt(
        await p.select<MergePolicyMode>({
          message: "Default PR merge autonomy for new Factories:",
          options: [
            {
              value: "human_only",
              label: "HNTL · Human merges PRs (Recommended default)",
              hint: "Agents verify & open PR; you merge",
            },
            {
              value: "auto_when_verified",
              label: "HOTL · Auto-merge when verified & high confidence",
              hint: "Requires QA PASS + Review APPROVE + confidence >= 0.85 + non-sensitive paths",
            },
          ],
          initialValue: mergeMode,
        }),
      );
    }
  }

  if (!interactive) {
    for (const harnessId of configured) {
      try {
        const discovery = await syncProvider(harnessId);
        if (!discovery.authenticated) console.warn(`"${harnessId}" requires authentication.`);
      } catch (error) {
        console.warn(
          `Capability sync failed for "${harnessId}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  // 4. GitHub Auth check (optional manual token if gh CLI isn't logged in)
  if (interactive && !host.gh.authenticated && !credentials.get("GITHUB_TOKEN")) {
    const setGh = unwrapPrompt(
      await p.confirm({
        message:
          "GitHub CLI is not authenticated. Store a GITHUB_TOKEN in ~/.animus/credentials.json now?",
        initialValue: false,
      }),
    );
    if (setGh) {
      const ghTok = unwrapPrompt(
        await p.password({
          message: "Paste GITHUB_TOKEN (saved locally with 0600 permissions):",
        }),
      ).trim();
      if (ghTok) {
        credentials.set("GITHUB_TOKEN", ghTok);
        p.log.success("Saved GITHUB_TOKEN to ~/.animus/credentials.json.");
      }
    }
  }

  // 5. systemd --user Autostart Service (Linux)
  let autostartSystemd = currentConfig.daemon.autostart_systemd;
  const systemdStatus = getSystemdServiceStatus();
  let wantsSystemd = false;
  if (options.installSystemd) {
    wantsSystemd = true;
  } else if (options.noSystemd) {
    wantsSystemd = false;
  } else if (interactive && host.systemdUser.available) {
    wantsSystemd = unwrapPrompt(
      await p.confirm({
        message: systemdStatus.installed
          ? `Update & enable systemd --user service (${systemdStatus.statusSummary})?`
          : "Install systemd --user service so the Animus daemon auto-starts in the background?",
        initialValue: true,
      }),
    );
  }

  if (wantsSystemd) {
    try {
      const installedSvc = installSystemdUserService({
        execCommand: process.execPath,
        execArgs: [options.cliEntryPath, "daemon", "serve"],
        homeDir: paths.homeDir,
      });
      autostartSystemd = true;
      if (interactive) p.log.success(installedSvc.message);
      else console.log(installedSvc.message);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (interactive) p.log.warn(`systemd --user setup skipped: ${errMsg}`);
      else console.warn(`systemd --user setup skipped: ${errMsg}`);
    }
  }

  // 6. Save ~/.animus/config.yaml
  const saved = userConfigStore.update({
    onboarding_completed_at: new Date().toISOString(),
    defaults: {
      orchestrator_harness: orchestratorHarness,
      orchestrator_model: orchestratorModel,
      worker_harness: workerHarness,
      worker_model: workerModel,
      merge_mode: mergeMode,
    },
    daemon: {
      autostart_systemd: autostartSystemd,
    },
  });

  // 7. Verify local daemon health
  try {
    const { client, state } = await ensureDaemonClient({
      homeDir: paths.homeDir,
      cliEntryPath: options.cliEntryPath,
    });
    const health = await client.health();
    const daemonMsg = `Daemon healthy at ${state.baseUrl} (PID ${health.pid})`;
    if (interactive) p.log.success(daemonMsg);
    else console.log(daemonMsg);
  } catch (error) {
    const warnMsg = `Could not start local daemon automatically: ${error instanceof Error ? error.message : String(error)}`;
    if (interactive) p.log.warn(warnMsg);
    else console.warn(warnMsg);
  }

  const summary = [
    `Config saved:   ${paths.userConfigPath}`,
    `Orchestrator:   ${saved.defaults.orchestrator_harness} / ${saved.defaults.orchestrator_model}`,
    `Workers:        ${saved.defaults.worker_harness} / ${saved.defaults.worker_model}`,
    `Merge policy:   ${saved.defaults.merge_mode}`,
    `systemd --user: ${saved.daemon.autostart_systemd ? "enabled" : "on-demand"}`,
    "",
    "Next step: cd <your-git-repo> && animus init",
  ].join("\n");

  if (interactive) {
    p.note(summary, "Animus Ready");
    p.outro("User-level onboarding complete.");
  } else {
    console.log(summary);
  }
}
