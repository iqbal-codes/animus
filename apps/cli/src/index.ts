#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  AcpRuntimeRegistry,
  authenticateAcpRuntime,
  syncAcpDiscovery,
  CredentialStore,
  getSystemdServiceStatus,
  inspectHostEnvironment,
  installSystemdUserService,
  loadFactoryConfig,
  resolveAnimusPaths,
  uninstallSystemdUserService,
  UserConfigStore,
  type MergePolicyMode,
  type PresetName,
} from "@animus/core";
import { Command } from "commander";
import {
  ensureDaemonClient,
  getRunningDaemonClient,
  type DaemonClient,
} from "./client/daemon-client.ts";
import { readDaemonState, startAnimusDaemon } from "./daemon/server.ts";
import { runStdioMcpBridge } from "./mcp-bridge.ts";
import { runProjectInitWizard } from "./onboarding/init-wizard.ts";
import { runUserSetupWizard } from "./onboarding/setup-wizard.ts";

function detectCurrentFactoryArg(explicitFactory?: string): string {
  if (explicitFactory) return explicitFactory;
  const cwd = resolve(process.cwd());
  if (existsSync(join(cwd, ".animus", "factory.yaml"))) {
    return cwd;
  }
  throw new Error(
    "No --factory specified and current directory does not contain .animus/factory.yaml.",
  );
}

async function attachToRun(client: DaemonClient, runId: string): Promise<void> {
  await client.streamRunEvents(runId, (ev) => {
    const p = ev.payload;
    if (ev.eventType === "text_delta" && typeof p["text"] === "string") {
      process.stdout.write(p["text"]);
      return;
    }
    if (ev.eventType === "thought_delta") {
      return;
    }
    if (ev.eventType === "artifact_published") {
      console.log(
        `\n[artifact] ${String(p["artifactId"])} (${String(p["kind"])}${p["isBinary"] ? ", binary" : ""}): ${String(p["title"])}`,
      );
      return;
    }
    if (ev.eventType === "approval_requested" || ev.eventType === "escalation_requested") {
      console.log(
        `\n[${ev.eventType}] ${String(p["title"])}\n${String(p["prompt"])}\nRespond with \`animus approve ${runId}\` or \`animus reply ${runId} "..."\``,
      );
      return;
    }
    console.log(`\n[${ev.eventType}] ${JSON.stringify(p)}`);
  });
}

export function createCliProgram(): Command {
  const program = new Command();
  program
    .name("animus")
    .description("Local-first, YAML-configured software factory engine and CLI")
    .version("0.1.0");

  const cliEntryPath = import.meta.path;
  const ensureDaemon = () => ensureDaemonClient({ cliEntryPath });

  // ---- setup (user-level onboarding) ----
  program
    .command("setup")
    .alias("onboard")
    .description(
      "Run first-time user-level onboarding (~/.animus: runtimes, defaults, auth, systemd)",
    )
    .option("-y, --yes", "Run non-interactively using detected defaults", false)
    .option("--systemd", "Install and enable the systemd --user daemon service (Linux)", false)
    .option("--no-systemd", "Skip systemd --user service installation")
    .action(async (opts) => {
      await runUserSetupWizard({
        yes: Boolean(opts.yes),
        installSystemd: Boolean(opts.systemd),
        noSystemd: opts.systemd === false,
        cliEntryPath,
      });
    });

  // ---- doctor (overall machine + repo health check) ----
  program
    .command("ui")
    .description("Ensure the local Animus daemon is running and open/serve the Web UI")
    .option("--port <port>", "Local port for serving built web UI", "3001")
    .action(async (opts) => {
      const paths = resolveAnimusPaths();
      const { state } = await ensureDaemon();
      const webDist = resolve(import.meta.dir, "../../..", "web", "dist");
      if (existsSync(join(webDist, "index.html"))) {
        const port = Number.parseInt(opts.port, 10) || 3001;
        interface UiWsProxyData {
          upstream: WebSocket | null;
          pendingMessages: Array<string | Buffer>;
        }
        const uiServer = Bun.serve<UiWsProxyData>({
          hostname: "127.0.0.1",
          port,
          async fetch(req, bunServer) {
            const url = new URL(req.url);
            if (url.pathname === "/animus-api/ws") {
              const current = readDaemonState(paths.daemonStatePath);
              if (!current) {
                return new Response(
                  JSON.stringify({
                    error: "Animus daemon is not running. Start it with `animus daemon start`.",
                    code: "DAEMON_OFFLINE",
                  }),
                  { status: 503, headers: { "Content-Type": "application/json" } },
                );
              }
              const upgraded = bunServer.upgrade(req, {
                data: { upstream: null, pendingMessages: [] },
              });
              if (upgraded) return undefined;
              return new Response("WebSocket upgrade failed", { status: 400 });
            }
            if (url.pathname.startsWith("/animus-api/")) {
              const current = readDaemonState(paths.daemonStatePath);
              if (!current) {
                return new Response(
                  JSON.stringify({
                    error: "Animus daemon is not running. Start it with `animus daemon start`.",
                    code: "DAEMON_OFFLINE",
                  }),
                  { status: 503, headers: { "Content-Type": "application/json" } },
                );
              }
              const target = `${current.baseUrl}/api/v1/${url.pathname.slice("/animus-api/".length)}${url.search}`;
              const headers = new Headers(req.headers);
              headers.set("Authorization", `Bearer ${current.token}`);
              headers.delete("host");
              try {
                return await fetch(target, {
                  method: req.method,
                  headers,
                  body: req.method !== "GET" && req.method !== "HEAD" ? req.body : undefined,
                });
              } catch (error) {
                return new Response(
                  JSON.stringify({
                    error: `Failed to reach Animus daemon: ${error instanceof Error ? error.message : String(error)}`,
                    code: "DAEMON_UNREACHABLE",
                  }),
                  { status: 503, headers: { "Content-Type": "application/json" } },
                );
              }
            }
            const filePath = join(webDist, url.pathname === "/" ? "index.html" : url.pathname);
            const file = Bun.file(filePath);
            if (await file.exists()) return new Response(file);
            return new Response(Bun.file(join(webDist, "index.html")));
          },
          websocket: {
            open(ws) {
              const current = readDaemonState(paths.daemonStatePath);
              if (!current) {
                ws.close(1013, "Animus daemon offline");
                return;
              }
              const upstreamUrl = `ws://127.0.0.1:${current.port}/api/v1/ws?token=${encodeURIComponent(current.token)}`;
              const upstream = new WebSocket(upstreamUrl);
              ws.data.upstream = upstream;
              upstream.addEventListener("open", () => {
                for (const msg of ws.data.pendingMessages) {
                  upstream.send(msg);
                }
                ws.data.pendingMessages = [];
              });
              upstream.addEventListener("message", (ev) => {
                try {
                  ws.send(typeof ev.data === "string" ? ev.data : String(ev.data));
                } catch {
                  upstream.close();
                }
              });
              upstream.addEventListener("close", (ev) => {
                try {
                  ws.close(ev.code || 1001, ev.reason || "Upstream closed");
                } catch {
                  // Ignore already-closed client socket
                }
              });
              upstream.addEventListener("error", () => {
                try {
                  ws.close(1011, "Upstream error");
                } catch {
                  // Ignore already-closed client socket
                }
              });
            },
            message(ws, message) {
              const upstream = ws.data.upstream;
              if (!upstream) return;
              if (upstream.readyState === WebSocket.OPEN) {
                upstream.send(message);
              } else if (upstream.readyState === WebSocket.CONNECTING) {
                ws.data.pendingMessages.push(message);
              }
            },
            close(ws) {
              try {
                ws.data.upstream?.close();
              } catch {
                // Ignore
              }
              ws.data.upstream = null;
            },
          },
        });
        console.log(`Animus Web UI listening at http://127.0.0.1:${uiServer.port}`);
        console.log(`Connected to Animus Daemon at ${state.baseUrl} (PID ${state.pid})`);
        await new Promise(() => {});
      } else {
        console.log(`Animus Daemon running at ${state.baseUrl} (PID ${state.pid})`);
        console.log("Start the Web UI dev server with: vp run dev:web (http://localhost:3001)");
      }
    });

  program
    .command("doctor [dir]")
    .description(
      "Check host prerequisites, user config, ACP runtimes, daemon, systemd, and current repo",
    )
    .action(async (dir?: string) => {
      const paths = resolveAnimusPaths();
      const host = inspectHostEnvironment();
      const userConfigStore = new UserConfigStore(paths.userConfigPath);
      const userCfg = userConfigStore.load();
      const registry = new AcpRuntimeRegistry(paths.runtimesDir, paths.runtimesManifestPath);
      const installed = registry.listInstalledOnly();
      const systemd = getSystemdServiceStatus();
      const runningClient = await getRunningDaemonClient();

      console.log("Animus Doctor");
      console.log(`  Home dir:       ${paths.homeDir}`);
      console.log(
        `  git:            ${host.git.available ? `OK (${host.git.version})` : "MISSING"}`,
      );
      console.log(
        `  gh CLI:         ${host.gh.available ? `${host.gh.authenticated ? "OK (authenticated)" : "installed (not authenticated)"} (${host.gh.version})` : "not installed"}`,
      );
      console.log(
        `  User config:    ${userConfigStore.exists() ? `OK (${userCfg.defaults.orchestrator_harness}/${userCfg.defaults.orchestrator_model} · workers=${userCfg.defaults.worker_harness}/${userCfg.defaults.worker_model} · merge=${userCfg.defaults.merge_mode})` : "not initialized (run `animus setup`)"}`,
      );
      console.log(
        `  ACP runtimes:   ${installed.length > 0 ? installed.map((r) => `${r.id}[${r.source}${r.enabled ? "" : ", disabled"}]`).join(", ") : "none installed (run `animus setup`)"}`,
      );
      console.log(
        `  Daemon:         ${runningClient ? "running" : "stopped (auto-starts on demand)"}`,
      );
      console.log(`  systemd --user: ${systemd.statusSummary}`);

      const repoDir = resolve(dir ?? process.cwd());
      if (existsSync(join(repoDir, ".animus", "factory.yaml"))) {
        try {
          const cfg = loadFactoryConfig(repoDir);
          console.log(
            `  Current repo:   VALID Factory "${cfg.factory.name}" (${Object.keys(cfg.agents).length} agents, ${Object.keys(cfg.workflows).length} workflows)`,
          );
        } catch (error) {
          console.log(
            `  Current repo:   INVALID (${error instanceof Error ? error.message : String(error)})`,
          );
        }
      } else {
        console.log("  Current repo:   no .animus/factory.yaml (run `animus init` to scaffold)");
      }
    });

  // ---- init (project-level scaffold) ----
  program
    .command("init")
    .description("Scaffold a Factory (.animus/) in a git repository and register it")
    .option("-y, --yes", "Skip interactive prompts and use detected repo + user defaults", false)
    .option("-p, --preset <preset>", "Starter preset: full-sdlc or minimal")
    .option("-n, --name <name>", "Factory name")
    .option("-b, --branch <branch>", "Default git branch")
    .option("--harness <harness>", "Override default ACP harness for both Orchestrator and Workers")
    .option("--orchestrator-model <model>", "Override Orchestrator model")
    .option("--worker-model <model>", "Override Worker agent model")
    .option(
      "--merge-mode <mode>",
      "Merge policy mode: human_only | auto_when_verified | always_auto",
    )
    .option("--force", "Overwrite existing .animus/ configuration", false)
    .option("--no-register", "Skip registering the Factory with the local daemon")
    .argument("[dir]", "Target git repository directory", ".")
    .action(async (dir: string, opts) => {
      const preset =
        opts.preset === "minimal"
          ? ("minimal" as PresetName)
          : opts.preset === "full-sdlc"
            ? ("full-sdlc" as PresetName)
            : undefined;
      const mergeMode =
        opts.mergeMode === "human_only" ||
        opts.mergeMode === "auto_when_verified" ||
        opts.mergeMode === "always_auto"
          ? (opts.mergeMode as MergePolicyMode)
          : undefined;

      await runProjectInitWizard({
        repoPath: resolve(dir),
        yes: Boolean(opts.yes),
        preset,
        name: opts.name,
        branch: opts.branch,
        orchestratorHarness: opts.harness,
        orchestratorModel: opts.orchestratorModel,
        workerHarness: opts.harness,
        workerModel: opts.workerModel,
        mergeMode,
        force: Boolean(opts.force),
        register: opts.register !== false,
        cliEntryPath,
      });
    });

  // ---- daemon ----
  const daemonCmd = program
    .command("daemon")
    .description("Manage the local Animus background daemon");

  daemonCmd
    .command("serve")
    .description("Run the Animus daemon in the foreground")
    .option("--port <port>", "Local TCP port (0 for random free port)", "0")
    .action(async (opts) => {
      const port = Number.parseInt(opts.port, 10) || 0;
      const running = await startAnimusDaemon({ port, cliEntryPath });
      console.log(`Animus daemon listening on ${running.state.baseUrl} (PID ${running.state.pid})`);
      let stopping = false;
      const shutdown = async (signal: string) => {
        if (stopping) return;
        stopping = true;
        console.log(
          `[${new Date().toISOString()}] Animus daemon received ${signal} (PID ${process.pid}); shutting down.`,
        );
        await running.stop();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown("SIGINT"));
      process.on("SIGTERM", () => void shutdown("SIGTERM"));
      // Keep process alive
      await new Promise(() => {});
    });

  daemonCmd
    .command("start")
    .description("Start the background Animus daemon if not running")
    .action(async () => {
      const { state } = await ensureDaemon();
      console.log(`Animus daemon running at ${state.baseUrl} (PID ${state.pid})`);
    });

  daemonCmd
    .command("status")
    .description("Show local Animus daemon status")
    .action(async () => {
      const paths = resolveAnimusPaths();
      const state = readDaemonState(paths.daemonStatePath);
      const client = await getRunningDaemonClient();
      if (!client || !state) {
        console.log("Animus daemon is stopped.");
        return;
      }
      const health = await client.health();
      console.log(
        `Animus daemon running at ${state.baseUrl} (PID ${health.pid}, home: ${health.homeDir})`,
      );
    });

  daemonCmd
    .command("stop")
    .description("Stop the running Animus daemon")
    .action(() => {
      const paths = resolveAnimusPaths();
      const state = readDaemonState(paths.daemonStatePath);
      if (!state) {
        console.log("Animus daemon is not running.");
        return;
      }
      try {
        process.kill(state.pid, "SIGTERM");
        console.log(`Sent SIGTERM to Animus daemon (PID ${state.pid}).`);
      } catch {
        console.log(`Daemon PID ${state.pid} is no longer running.`);
      }
    });

  daemonCmd
    .command("restart")
    .description("Restart the Animus daemon so it runs the current CLI code")
    .action(async () => {
      const paths = resolveAnimusPaths();
      const state = readDaemonState(paths.daemonStatePath);
      if (state) {
        try {
          process.kill(state.pid, "SIGTERM");
        } catch {
          // The daemon already exited.
        }
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline && readDaemonState(paths.daemonStatePath)) {
          await Bun.sleep(100);
        }
      }
      const { state: next } = await ensureDaemon();
      console.log(`Animus daemon restarted at ${next.baseUrl} (PID ${next.pid}).`);
    });

  daemonCmd
    .command("logs")
    .description("Print recent daemon log lines")
    .action(() => {
      const paths = resolveAnimusPaths();
      const logFile = join(paths.logsDir, "daemon.log");
      if (!existsSync(logFile)) {
        console.log("(No daemon logs yet)");
        return;
      }
      console.log(readFileSync(logFile, "utf8"));
    });

  daemonCmd
    .command("install-service")
    .description("Install and enable the systemd --user service for the Animus daemon (Linux)")
    .option("--skip-systemctl", "Write the unit file only without calling systemctl", false)
    .action((opts) => {
      const paths = resolveAnimusPaths();
      const res = installSystemdUserService({
        execCommand: process.execPath,
        execArgs: [cliEntryPath, "daemon", "serve"],
        homeDir: paths.homeDir,
        skipSystemctl: Boolean(opts.skipSystemctl),
      });
      const userConfigStore = new UserConfigStore(paths.userConfigPath);
      userConfigStore.update({ daemon: { autostart_systemd: true } });
      console.log(res.message);
    });

  daemonCmd
    .command("uninstall-service")
    .description("Disable and remove the systemd --user service for the Animus daemon")
    .option("--skip-systemctl", "Remove unit file without calling systemctl", false)
    .action((opts) => {
      const paths = resolveAnimusPaths();
      const res = uninstallSystemdUserService({
        skipSystemctl: Boolean(opts.skipSystemctl),
      });
      const userConfigStore = new UserConfigStore(paths.userConfigPath);
      if (userConfigStore.exists()) {
        userConfigStore.update({ daemon: { autostart_systemd: false } });
      }
      console.log(
        res.removed
          ? `Removed systemd user service at ${res.unitPath}.`
          : `No systemd user service found at ${res.unitPath}.`,
      );
    });

  daemonCmd
    .command("service-status")
    .description("Show systemd --user service installation and active status")
    .action(() => {
      const status = getSystemdServiceStatus();
      console.log(`Unit path: ${status.unitPath}`);
      console.log(`Status:    ${status.statusSummary}`);
    });

  // ---- runtime ----
  const runtimeCmd = program.command("runtime").description("Manage Animus-managed ACP runtimes");

  runtimeCmd
    .command("sync")
    .description("Sync the local ACP runtime catalog from the official ACP Registry")
    .action(async () => {
      const { client } = await ensureDaemon();
      const res = await client.syncRuntimes();
      console.log(`Synced official ACP Registry v${res.version} (${res.count} agents available).`);
    });

  runtimeCmd
    .command("list")
    .description("List available and installed ACP harness runtimes")
    .option("--all", "Show all agents from the synced official ACP Registry catalog", false)
    .action(async (opts) => {
      const { client } = await ensureDaemon();
      const runtimes = await client.listRuntimes(Boolean(opts.all));
      for (const rt of runtimes) {
        console.log(
          `${rt.canonicalId.padEnd(20)} ${rt.installed ? "INSTALLED" : "AVAILABLE"}  ${rt.version.padEnd(10)} ${rt.executablePath ?? rt.displayName}`,
        );
      }
    });

  runtimeCmd
    .command("install <harness>")
    .description("Install an isolated ACP harness runtime under ~/.animus/runtimes/")
    .action(async (harness: string) => {
      const { client } = await ensureDaemon();
      const rt = await client.installRuntime(harness);
      console.log(`Installed ACP runtime "${rt.id}" (${rt.version}) at ${rt.executablePath}`);
    });

  runtimeCmd
    .command("add <id>")
    .description("Register a custom local ACP command (e.g. agy-multi acp) with literal args")
    .requiredOption("-c, --command <cmd>", "Executable name on PATH or absolute path")
    .option(
      "-a, --arg <arg>",
      "Literal command argument (repeatable)",
      (v, prev: string[]) => [...prev, v],
      [],
    )
    .option(
      "-e, --env <pair>",
      "Environment variable KEY=VALUE (repeatable)",
      (v, prev: string[]) => [...prev, v],
      [],
    )
    .option("-n, --name <displayName>", "Display name")
    .option("--thinking-key <key>", "ACP config option key for thinking level", "thought_level")
    .action(async (id: string, opts) => {
      const env: Record<string, string> = {};
      for (const pair of opts.env as string[]) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx <= 0) {
          throw new Error(`Invalid --env "${pair}". Expected KEY=VALUE.`);
        }
        env[pair.slice(0, eqIdx)] = pair.slice(eqIdx + 1);
      }
      const { client } = await ensureDaemon();
      const rt = await client.addLocalRuntime({
        id,
        command: opts.command,
        args: opts.arg,
        env,
        displayName: opts.name,
        thinkingConfigKey: opts.thinkingKey,
      });
      console.log(
        `Registered local ACP runtime "${rt.canonicalId}" -> ${rt.executablePath} ${rt.args.join(" ")}`,
      );
    });

  runtimeCmd
    .command("remove <id>")
    .description("Remove a custom local ACP runtime registration")
    .action(async (id: string) => {
      const { client } = await ensureDaemon();
      await client.removeLocalRuntime(id);
      console.log(`Removed local ACP runtime "${id}".`);
    });

  runtimeCmd
    .command("probe <harness>")
    .description(
      "Probe an installed ACP runtime (initialize + session/new) to inspect version, models, options, and auth",
    )
    .option("--cwd <dir>", "Working directory for the disposable probe session", process.cwd())
    .action(async (harness: string, opts) => {
      const { client } = await ensureDaemon();
      const res = await client.probeRuntime(harness, resolve(opts.cwd));
      console.log(`Harness:  ${res.canonicalId} (${res.source})`);
      console.log(`Command:  ${res.executablePath} ${res.args.join(" ")}`);
      console.log(
        `Agent:    ${res.agentInfo ? `${res.agentInfo.name} v${res.agentInfo.version}` : "(unknown)"} (ACP v${res.protocolVersion})`,
      );
      console.log(
        `Caps:     loadSession=${res.capabilities.loadSession} httpMcp=${res.capabilities.httpMcp} image=${res.capabilities.imagePrompt}`,
      );
      console.log(
        `Auth:     ${res.authenticated ? "authenticated" : `required (${res.authError ?? "sign in"})`}`,
      );
      if (res.authMethods.length > 0) {
        console.log(`Methods:  ${res.authMethods.map((m) => m.id).join(", ")}`);
      }
      if (res.models.length > 0) {
        console.log(`Models (${res.models.length}):`);
        for (const m of res.models) {
          console.log(`  - ${m.id}${m.name !== m.id ? ` (${m.name})` : ""}`);
        }
      }
      if (res.configOptions.length > 0) {
        console.log("Config Options:");
        for (const opt of res.configOptions) {
          console.log(
            `  - ${opt.id} [${opt.category ?? "other"}] current=${opt.currentValue ?? "?"} values=${opt.values.join("|")}`,
          );
        }
      }
    });

  runtimeCmd
    .command("login <harness>")
    .description("Authenticate a managed ACP runtime using the ACP authenticate protocol")
    .option("-m, --method <methodId>", "ACP auth method id (e.g. oauth-personal, gemini-api-key)")
    .action(async (harness: string, opts) => {
      const paths = resolveAnimusPaths();
      const registry = new AcpRuntimeRegistry(paths.runtimesDir, paths.runtimesManifestPath);
      const creds = new CredentialStore(paths.credentialsPath);
      const result = await authenticateAcpRuntime({
        registry,
        harnessId: harness,
        profileDir: join(paths.homeDir, "profiles", harness),
        methodId: opts.method,
        env: creds.getAllResolved(),
        onStderr: (text) => process.stderr.write(text),
      });
      console.log(`Authenticated ACP runtime "${harness}" using method "${result.methodId}".`);
      try {
        await syncAcpDiscovery({
          registry,
          harnessId: harness,
          cwd: process.cwd(),
          profileDir: join(paths.homeDir, "profiles", harness),
          env: creds.getAllResolved(),
        });
      } catch (error) {
        console.warn(
          `Capability sync failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });

  runtimeCmd
    .command("doctor")
    .description("Check ACP runtimes and credentials readiness")
    .action(async () => {
      const { client } = await ensureDaemon();
      const paths = resolveAnimusPaths();
      const creds = new CredentialStore(paths.credentialsPath);
      const runtimes = await client.listRuntimes();
      console.log(`Animus Home: ${paths.homeDir}`);
      console.log(`Stored credentials: ${creds.listKeys().join(", ") || "(none)"}`);
      console.log(`GitHub token available: ${creds.resolveGitHubToken() ? "yes" : "no"}`);
      console.log("ACP Runtimes:");
      for (const rt of runtimes) {
        const missingEnv = rt.manifest.requiredEnv.filter((k) => !creds.get(k));
        console.log(
          `  - ${rt.id}: ${rt.installed ? "ok" : "not installed"}${missingEnv.length > 0 ? ` (missing env: ${missingEnv.join(", ")})` : ""}`,
        );
      }
    });

  // ---- auth ----
  const authCmd = program.command("auth").description("Manage local credentials in ~/.animus/");

  authCmd
    .command("set <key> <value>")
    .description("Store a secret/API key in ~/.animus/credentials.json (0600)")
    .action((key: string, value: string) => {
      const creds = new CredentialStore(resolveAnimusPaths().credentialsPath);
      creds.set(key, value);
      console.log(`Saved credential "${key}".`);
    });

  authCmd
    .command("list")
    .description("List stored credential keys (values are never printed)")
    .action(() => {
      const creds = new CredentialStore(resolveAnimusPaths().credentialsPath);
      const keys = creds.listKeys();
      if (keys.length === 0) {
        console.log("(No credentials stored)");
        return;
      }
      for (const k of keys) console.log(k);
    });

  authCmd
    .command("remove <key>")
    .description("Remove a stored credential key")
    .action((key: string) => {
      const creds = new CredentialStore(resolveAnimusPaths().credentialsPath);
      const removed = creds.remove(key);
      console.log(removed ? `Removed "${key}".` : `Credential "${key}" not found.`);
    });

  // ---- factory ----
  const factoryCmd = program.command("factory").description("Manage registered Factories");

  factoryCmd
    .command("list")
    .description("List registered Factories")
    .action(async () => {
      const { client } = await ensureDaemon();
      const factories = await client.listFactories();
      if (factories.length === 0) {
        console.log("(No Factories registered. Run `animus init` inside a git repo.)");
        return;
      }
      for (const f of factories) {
        console.log(`${f.id}  ${f.name.padEnd(20)}  ${f.repoPath}`);
      }
    });

  factoryCmd
    .command("add [dir]")
    .description("Register an existing repository containing .animus/")
    .action(async (dir = ".") => {
      const { client } = await ensureDaemon();
      const factory = await client.registerFactory(resolve(dir));
      console.log(`Registered "${factory.name}" (${factory.id}) -> ${factory.repoPath}`);
    });

  factoryCmd
    .command("remove <factory>")
    .description("Unregister a Factory from the local daemon")
    .action(async (factory: string) => {
      const { client } = await ensureDaemon();
      await client.removeFactory(factory);
      console.log(`Removed Factory "${factory}".`);
    });

  factoryCmd
    .command("validate [dir]")
    .description("Validate .animus/ YAML configuration")
    .action((dir = ".") => {
      const cfg = loadFactoryConfig(resolve(dir));
      console.log(
        `Valid Factory "${cfg.factory.name}": ${Object.keys(cfg.agents).length} agent(s), ${Object.keys(cfg.workflows).length} workflow(s).`,
      );
      for (const w of cfg.warnings) {
        console.warn(`Warning: ${w}`);
      }
    });

  // ---- run / chat / runs / attach / approve / reply / resume / cancel ----
  program
    .command("run <prompt>")
    .description("Start a new Run in a Factory")
    .option("-f, --factory <factory>", "Factory id, name, or path")
    .option("-w, --workflow <workflow>", "Preferred Workflow id")
    .option("-a, --attach", "Attach to live Run event stream", false)
    .action(async (prompt: string, opts) => {
      const factoryArg = detectCurrentFactoryArg(opts.factory);
      const { client } = await ensureDaemon();
      // Auto-register if user pointed at a local directory not yet registered
      if (existsSync(join(resolve(factoryArg), ".animus", "factory.yaml"))) {
        await client.registerFactory(resolve(factoryArg));
      }
      const run = await client.startRun({
        factory: factoryArg,
        prompt,
        workflow: opts.workflow,
      });
      console.log(`Started Run ${run.id} (status: ${run.status})`);
      if (opts.attach) {
        await attachToRun(client, run.id);
      }
    });

  program
    .command("chat")
    .description("Start an interactive prompt loop with a Factory Orchestrator")
    .option("-f, --factory <factory>", "Factory id, name, or path")
    .option("-w, --workflow <workflow>", "Preferred Workflow id")
    .action(async (opts) => {
      const factoryArg = detectCurrentFactoryArg(opts.factory);
      const { client } = await ensureDaemon();
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      console.log(`Connected to Factory "${factoryArg}". Type a task (or /exit to quit).`);
      for await (const line of rl) {
        const prompt = line.trim();
        if (!prompt) continue;
        if (prompt === "/exit" || prompt === "/quit") break;
        const run = await client.startRun({
          factory: factoryArg,
          prompt,
          workflow: opts.workflow,
        });
        console.log(`Run ${run.id} started...`);
        await attachToRun(client, run.id);
        console.log("\n---");
      }
      rl.close();
    });

  program
    .command("runs")
    .description("List Runs across Factories")
    .option("-f, --factory <factory>", "Filter by Factory")
    .option("-s, --status <status>", "Filter by open, waiting_human, settled, or archived")
    .option("--archived", "Include archived Runs")
    .action(async (opts) => {
      const { client } = await ensureDaemon();
      const runs = (await client.listRuns({ factory: opts.factory, status: opts.status })).filter(
        (run) => opts.archived || opts.status || run.status !== "archived",
      );
      if (runs.length === 0) {
        console.log("(No Runs found)");
        return;
      }
      for (const r of runs) {
        console.log(
          `${r.id}  ${r.status.padEnd(18)}  del=${r.delegationCount} fix=${r.fixLoopCount} tok=${r.totalTokens} $${r.estimatedCostUsd.toFixed(3)}  ${r.prompt.slice(0, 50)}`,
        );
      }
    });

  program
    .command("inspect <runId>")
    .description(
      "Show detailed Run timeline, per-Agent sessions, token/cost breakdown, and Guardrails",
    )
    .option("--json", "Output full inspection payload as JSON", false)
    .option("--deltas", "Include low-level text/thought delta events in timeline", false)
    .action(async (runId: string, opts) => {
      const { client } = await ensureDaemon();
      const data = await client.getRun(runId, Boolean(opts.deltas));
      if (opts.json) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }

      const { run, sessions, artifacts, telemetry, guardrails, timeline } = data;
      const startMs = run.startedAt ? Date.parse(run.startedAt) : Date.parse(run.createdAt);
      const endMs = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
      const durationSec = (Math.max(0, endMs - startMs) / 1000).toFixed(1);

      console.log(`Run:        ${run.id}  [${run.status}]  (${durationSec}s)`);
      console.log(`Mode:       ${run.executionMode}`);
      if (run.selectedWorkflowId) {
        console.log(
          `Workflow:   ${run.selectedWorkflowId}${run.selectedWorkflowName ? ` (${run.selectedWorkflowName})` : ""}`,
        );
      }
      if (run.selectedPlaybook) console.log(`Legacy PB:  ${run.selectedPlaybook}`);
      if (run.branchName) console.log(`Branch:     ${run.branchName}`);
      if (run.worktreePath) console.log(`Worktree:   ${run.worktreePath}`);
      if (run.prUrl) console.log(`PR:         ${run.prUrl}`);
      if (run.mergedAt) {
        console.log(
          `Merged:     ${run.mergedAt} (${run.mergeStrategy ?? "auto"}${typeof run.mergeConfidence === "number" ? `, confidence=${run.mergeConfidence.toFixed(2)}` : ""})`,
        );
      }
      if (run.errorMessage) console.log(`Error:      ${run.errorMessage}`);

      console.log("\nBudget & Guardrails:");
      console.log(
        `  Delegations: ${run.delegationCount}${guardrails ? ` / ${guardrails.max_delegations}` : ""}`,
      );
      console.log(
        `  Fix Loops:   ${run.fixLoopCount}${guardrails ? ` / ${guardrails.max_fix_loops}` : ""}`,
      );
      console.log(
        `  Tokens:      ${run.totalTokens.toLocaleString()}${guardrails?.max_tokens ? ` / ${guardrails.max_tokens.toLocaleString()}` : ""}`,
      );
      console.log(
        `  Est. Cost:   $${run.estimatedCostUsd.toFixed(4)}${guardrails ? ` / $${guardrails.max_budget_usd.toFixed(2)}` : ""}`,
      );
      if (telemetry) {
        const reasons = JSON.parse(telemetry.anomalyReasonsJson) as string[];
        console.log(
          `  Telemetry:   denials=${telemetry.permissionDenials} escalations=${telemetry.escalationCount} anomaly=${telemetry.isAnomalous ? reasons.join(",") : "no"}`,
        );
      }

      console.log(`\nAgent Sessions (${sessions.length}):`);
      for (const s of sessions) {
        const sStart = Date.parse(s.startedAt);
        const sEnd = s.finishedAt ? Date.parse(s.finishedAt) : Date.now();
        const sSec = (Math.max(0, sEnd - sStart) / 1000).toFixed(1);
        const tokTotal = Math.max(s.tokensIn + s.tokensOut + s.thoughtTokens, s.contextUsedTokens);
        console.log(
          `  - ${s.id}  ${s.agentId.padEnd(13)} ${s.model.padEnd(18)} [${s.thinkingLevel}] ${s.status.padEnd(9)} ${sSec.padStart(5)}s  tok=${tokTotal} (in=${s.tokensIn} out=${s.tokensOut} ctx=${s.contextUsedTokens}/${s.contextWindowSize}) $${s.costUsd.toFixed(4)}`,
        );
      }

      console.log(`\nArtifacts (${artifacts.length}):`);
      for (const a of artifacts) {
        console.log(
          `  - ${a.id}  ${a.kind.padEnd(14)} ${a.mimeType.padEnd(15)} ${String(a.byteSize).padStart(7)}B  ${a.title}`,
        );
      }

      console.log(`\nTimeline (${timeline.length} events):`);
      for (const item of timeline) {
        const time = item.timestamp.slice(11, 19);
        const agentTag =
          typeof item.payload["agentId"] === "string" ? `[${item.payload["agentId"]}] ` : "";
        const detail =
          item.eventType === "tool_call" || item.eventType === "tool_update"
            ? `${String(item.payload["title"] ?? "")} (${String(item.payload["status"] ?? "")})`
            : item.eventType === "permission"
              ? `${String(item.payload["decision"])} ${String(item.payload["toolTitle"])} — ${String(item.payload["reason"])}`
              : item.eventType === "artifact_published"
                ? `${String(item.payload["artifactId"])} (${String(item.payload["kind"])}) ${String(item.payload["title"])}`
                : item.eventType === "usage_update"
                  ? `ctx=${String(item.payload["used"])}/${String(item.payload["size"])} tok=${String(item.payload["totalTokens"])} $${Number(item.payload["costUsd"] ?? 0).toFixed(4)}`
                  : item.eventType === "delegation_started"
                    ? `-> ${String(item.payload["targetAgentId"])}${item.payload["isFixLoop"] ? " [FIX LOOP]" : ""}`
                    : item.eventType === "workflow_selected"
                      ? `${String(item.payload["workflowId"])}${item.payload["reason"] ? ` — ${String(item.payload["reason"])}` : ""}`
                      : item.eventType === "workflow_stage_started" ||
                          item.eventType === "workflow_stage_completed" ||
                          item.eventType === "workflow_stage_failed"
                        ? `${String(item.payload["stageId"])}${item.payload["outcome"] ? ` (${String(item.payload["outcome"])})` : ""}`
                        : item.eventType === "pr_merged"
                          ? `${String(item.payload["prUrl"] ?? "")} (${String(item.payload["mode"])}:${String(item.payload["method"])}, confidence=${String(item.payload["confidence"])})`
                          : item.eventType === "guardrail_exceeded" ||
                              item.eventType === "guardrail_budget_cutoff" ||
                              item.eventType === "guardrail_blocked_merge" ||
                              item.eventType === "guardrail_blocked_finish"
                            ? String(item.payload["reason"] ?? JSON.stringify(item.payload))
                            : JSON.stringify(item.payload).slice(0, 120);
        console.log(`  ${time}  ${item.eventType.padEnd(24)} ${agentTag}${detail}`);
      }
    });

  program
    .command("attach <runId>")
    .description("Attach to a Run's live SSE event stream")
    .action(async (runId: string) => {
      const { client } = await ensureDaemon();
      await attachToRun(client, runId);
    });

  program
    .command("approve <runId>")
    .description("Approve or reject a pending Approval Gate on a Run")
    .option("--reject", "Reject the Approval Gate instead of approving", false)
    .option("-r, --reason <reason>", "Optional note or rejection reason")
    .option("--steer", "Deny and continue with the supplied guidance", false)
    .action(async (runId: string, opts) => {
      const { client } = await ensureDaemon();
      const approval = await client.approveRun(
        runId,
        !(opts.reject || opts.steer),
        opts.reason,
        opts.steer,
      );
      console.log(`Approval ${approval.id} marked "${approval.status}".`);
    });

  program
    .command("reply <runId> <message>")
    .description("Reply to a pending Escalation on a Run")
    .option("-c, --choice <choiceId>", "Select a structured choice option ID")
    .action(async (runId: string, message: string, opts) => {
      const { client } = await ensureDaemon();
      const approval = await client.replyToRun(runId, message, undefined, opts.choice);
      console.log(`Replied to Escalation ${approval.id}.`);
    });

  program
    .command("resume <runId>")
    .description(
      "Resume an interrupted or awaiting Run from its persisted Artifacts and Run Workspace",
    )
    .option("-m, --message <message>", "Optional guidance for the Orchestrator")
    .option("-a, --attach", "Attach to live event stream after resuming", false)
    .action(async (runId: string, opts) => {
      const { client } = await ensureDaemon();
      const run = await client.resumeRun(runId, opts.message);
      console.log(`Resumed Run ${run.id} (status: ${run.status}).`);
      if (opts.attach) {
        await attachToRun(client, run.id);
      }
    });

  program
    .command("cancel <runId>")
    .description("Cancel a running or queued Run")
    .action(async (runId: string) => {
      const { client } = await ensureDaemon();
      const run = await client.cancelRun(runId);
      console.log(`Cancelled Run ${run.id}.`);
    });

  program
    .command("follow-up <runId> <message>")
    .description("Send a follow-up to a Run or steer a specialist")
    .option("--agent <agentId>", "Target Agent")
    .option("--fresh", "Start with fresh Agent context", false)
    .option("-a, --attach", "Attach to the Run after sending", false)
    .action(async (runId: string, message: string, opts) => {
      const { client } = await ensureDaemon();
      const run = await client.sendRunMessage(runId, {
        message,
        agentId: opts.agent,
        contextMode: opts.fresh ? "fresh" : undefined,
      });
      console.log(`Sent follow-up to Run ${run.id} (${run.status}).`);
      if (opts.attach) await attachToRun(client, run.id);
    });

  program
    .command("settle <runId>")
    .description("Settle an idle Run after its guardrails pass")
    .option("--summary <summary>", "Settlement summary")
    .action(async (runId: string, opts) => {
      const { client } = await ensureDaemon();
      const run = await client.setRunLifecycle(runId, "settle", opts.summary);
      console.log(`Run ${run.id} settled.`);
    });

  program
    .command("archive <runId>")
    .description("Archive a Run and tear down its environment")
    .option("--undo", "Unarchive the Run", false)
    .action(async (runId: string, opts) => {
      const { client } = await ensureDaemon();
      const run = await client.setRunLifecycle(runId, opts.undo ? "unarchive" : "archive");
      console.log(`Run ${run.id} is ${run.status}.`);
    });

  // ---- artifacts ----
  program
    .command("artifacts <runId>")
    .description("List or inspect Artifacts (documents and binary evidence) for a Run")
    .option("--show <artifactId>", "Print text content or storage path of a specific Artifact")
    .action(async (runId: string, opts) => {
      const { client } = await ensureDaemon();
      const items = await client.listArtifacts(runId);
      if (opts.show) {
        const match = items.find((a) => a.id === opts.show);
        if (!match) throw new Error(`Artifact "${opts.show}" not found in Run "${runId}".`);
        if (match.isBinary) {
          console.log(
            `Binary Artifact: ${match.title} (${match.mimeType}, ${match.byteSize} bytes)\nLocal path: ${match.storagePath}`,
          );
          return;
        }
        const res = await client.fetchArtifactContent(runId, match.id);
        console.log(await res.text());
        return;
      }
      if (items.length === 0) {
        console.log("(No Artifacts)");
        return;
      }
      for (const a of items) {
        console.log(
          `${a.id}  ${a.kind.padEnd(15)}  ${a.mimeType.padEnd(16)}  ${String(a.byteSize).padStart(8)}B  ${a.title}`,
        );
      }
    });

  // ---- retro / learnings / proposals / clean ----
  program
    .command("retro")
    .description("Run the Retrospective Agent on recent or specific Runs")
    .option("-f, --factory <factory>", "Factory id, name, or path")
    .option("--run <runId>", "Specific Run id to analyze")
    .action(async (opts) => {
      const factoryArg = detectCurrentFactoryArg(opts.factory);
      const { client } = await ensureDaemon();
      const res = await client.triggerRetro(factoryArg, opts.run ? [opts.run] : undefined);
      console.log(
        `Retrospective ${res.runId} finished: ${res.learningsCreated} learning(s), ${res.proposalsCreated} proposal(s).`,
      );
    });

  const learningsCmd = program
    .command("learnings")
    .description("Inspect or manage local Learnings");

  learningsCmd
    .command("list")
    .option("-f, --factory <factory>", "Filter by Factory")
    .action(async (opts) => {
      const { client } = await ensureDaemon();
      const items = await client.listLearnings(opts.factory);
      if (items.length === 0) {
        console.log("(No Learnings recorded yet)");
        return;
      }
      for (const l of items) {
        console.log(`${l.id}  [${l.agentId ?? "factory"}]  ${l.title}\n  ${l.content}`);
      }
    });

  learningsCmd.command("delete <id>").action(async (id: string) => {
    const { client } = await ensureDaemon();
    await client.deleteLearning(id);
    console.log(`Deleted Learning ${id}.`);
  });

  const proposalsCmd = program
    .command("proposals")
    .description("Inspect, approve, or reject Improvement Proposals");

  proposalsCmd
    .command("list")
    .option("-f, --factory <factory>", "Filter by Factory")
    .option("-s, --status <status>", "Filter by status (pending|applied|rejected)")
    .action(async (opts) => {
      const { client } = await ensureDaemon();
      const items = await client.listProposals(opts.factory, opts.status);
      if (items.length === 0) {
        console.log("(No Improvement Proposals)");
        return;
      }
      for (const p of items) {
        console.log(`${p.id}  ${p.status.padEnd(10)}  ${p.targetPath}  — ${p.title}`);
      }
    });

  proposalsCmd.command("show <id>").action(async (id: string) => {
    const { client } = await ensureDaemon();
    const items = await client.listProposals();
    const match = items.find((p) => p.id === id);
    if (!match) throw new Error(`Proposal "${id}" not found.`);
    console.log(`Title: ${match.title}`);
    console.log(`Target: ${match.targetPath}`);
    console.log(`Status: ${match.status}`);
    console.log(`Rationale: ${match.rationale}\n`);
    console.log(match.unifiedDiff);
  });

  proposalsCmd.command("approve <id>").action(async (id: string) => {
    const { client } = await ensureDaemon();
    const p = await client.approveProposal(id);
    console.log(`Applied Improvement Proposal ${p.id} to ${p.targetPath}.`);
  });

  proposalsCmd.command("reject <id>").action(async (id: string) => {
    const { client } = await ensureDaemon();
    const p = await client.rejectProposal(id);
    console.log(`Rejected Improvement Proposal ${p.id}.`);
  });

  const workflowCmd = program
    .command("workflow")
    .description("Inspect, validate, simulate, and migrate Workflows");

  workflowCmd
    .command("list")
    .description("List Workflows in the current or specified Factory")
    .option("-f, --factory <factory>", "Factory id, name, or path")
    .action(async (opts) => {
      const factoryArg = detectCurrentFactoryArg(opts.factory);
      const { client } = await ensureDaemon();
      const { workflows, legacyPlaybooks } = await client.listWorkflows(factoryArg);
      for (const wf of workflows) {
        console.log(`${wf.id.padEnd(18)} ${wf.name} (${wf.stages.length} stages)`);
      }
      if (legacyPlaybooks.length > 0) {
        console.log(`Legacy Playbooks pending migration: ${legacyPlaybooks.join(", ")}`);
      }
    });

  workflowCmd
    .command("validate <file>")
    .description("Validate a Workflow YAML file against a Factory")
    .option("-f, --factory <factory>", "Factory id, name, or path")
    .action(async (file: string, opts) => {
      const factoryArg = detectCurrentFactoryArg(opts.factory);
      const yaml = readFileSync(resolve(file), "utf8");
      const { client } = await ensureDaemon();
      const res = await client.validateWorkflow(factoryArg, { yaml });
      if (!res.valid) {
        for (const err of res.errors) console.error(`ERROR: ${err.message}`);
        process.exit(1);
      }
      console.log(`Valid Workflow (${res.warnings.length} warning(s)).`);
      for (const w of res.warnings) console.warn(`WARN: ${w.message}`);
    });

  workflowCmd
    .command("simulate <workflowId>")
    .description("Simulate a Workflow path with optional outcome overrides")
    .option("-f, --factory <factory>", "Factory id, name, or path")
    .option("--outcomes <json>", "JSON map of stageId -> outcome or outcome[]")
    .option("--choices <json>", "JSON map of stageId -> escalation choiceId")
    .option("--outputs <json>", "JSON map of stageId -> simulated stage output object")
    .option("--trigger <json>", "JSON object of initial trigger data")
    .action(async (workflowId: string, opts) => {
      const factoryArg = detectCurrentFactoryArg(opts.factory);
      const { client } = await ensureDaemon();
      const res = await client.simulateWorkflow(factoryArg, {
        workflowId,
        stageOutcomes: opts.outcomes
          ? (JSON.parse(opts.outcomes) as Record<string, string | string[]>)
          : undefined,
        escalationChoices: opts.choices
          ? (JSON.parse(opts.choices) as Record<string, string | string[]>)
          : undefined,
        stageOutputs: opts.outputs
          ? (JSON.parse(opts.outputs) as Record<string, Record<string, unknown>>)
          : undefined,
        triggerData: opts.trigger
          ? (JSON.parse(opts.trigger) as Record<string, unknown>)
          : undefined,
      });
      for (const step of res.steps) {
        console.log(
          `${step.step}. ${step.stageId} (${step.outcome}) -> ${step.transitionType}${step.nextStageId ? `:${step.nextStageId}` : ""}`,
        );
      }
      console.log(
        res.completed
          ? `Completed (${res.terminalStatus})`
          : res.pausedAtEscalation
            ? `Paused at Escalation: ${res.pausedAtEscalation.reason}`
            : res.blockedByGuardrail
              ? "Blocked by Guardrail"
              : "Stopped",
      );
    });

  workflowCmd
    .command("migrate")
    .description("Migrate built-in Playbooks and Trigger references to Workflows")
    .option("-f, --factory <factory>", "Factory id, name, or path")
    .action(async (opts) => {
      const factoryArg = detectCurrentFactoryArg(opts.factory);
      const { client } = await ensureDaemon();
      const res = await client.migrateWorkflows(factoryArg);
      console.log(`Converted Workflows: ${res.convertedWorkflows.join(", ") || "(none)"}`);
      console.log(`Direct delegation:   ${res.directDelegationPlaybooks.join(", ") || "(none)"}`);
      console.log(`Updated Triggers:    ${res.updatedTriggers.join(", ") || "(none)"}`);
      if (res.remainingLegacyPlaybooks.length > 0) {
        console.warn(
          `Custom Playbooks requiring manual Workflow authoring: ${res.remainingLegacyPlaybooks.join(", ")}`,
        );
      }
    });

  program
    .command("clean")
    .description("Clean up expired Run Workspaces and binary Artifacts")
    .option("-f, --factory <factory>", "Clean a specific Factory")
    .option("--dry-run", "Show what would be removed without deleting", false)
    .action(async (opts) => {
      const { client } = await ensureDaemon();
      const res = await client.clean({ factory: opts.factory, dryRun: opts.dryRun });
      console.log(
        `${opts.dryRun ? "[dry-run] " : ""}Worktrees: ${res.removedWorktrees.length}, Binary Artifacts: ${res.removedBinaryArtifacts.length}, Freed: ${res.freedBytes} bytes.`,
      );
    });

  // ---- internal stdio MCP bridge ----
  program
    .command("_mcp-bridge", { hidden: true })
    .requiredOption("--url <url>")
    .option("--token <token>")
    .action(async (opts) => {
      const token = opts.token ?? process.env["ANIMUS_MCP_TOKEN"] ?? "";
      await runStdioMcpBridge(opts.url, token);
    });

  return program;
}

if (import.meta.main) {
  const program = createCliProgram();
  await program.parseAsync(process.argv).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
