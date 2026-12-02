import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  AcpRuntimeRegistry,
  antigravityCliManifestSchema,
  authenticateAcpRuntime,
  ControlChatEngine,
  ControlChatMcpRegistry,
  CredentialStore,
  ensureAnimusDirs,
  openAnimusDb,
  PermissionEvaluator,
  probeAcpRuntime,
  readAcpDiscovery,
  resolveAnimusPaths,
  runAcpPrompt,
  RunEngine,
  syncAcpDiscovery,
  UserConfigStore,
  validateArchiveEntryPaths,
  WorkspaceHookSupervisor,
  GitWorktreeManager,
  ArtifactStore,
  McpSessionRegistry,
  OperatorNotifier,
  RetrospectiveStore,
} from "../src/index.ts";

describe("Hybrid ACP Runtime Registry (local, antigravity-cli, registry safety)", () => {
  test("registers, probes, and removes a custom local ACP command with literal args", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-rt-"));
    try {
      const registry = new AcpRuntimeRegistry(join(base, "runtimes"), join(base, "runtimes.yaml"));
      const fakeAgent = resolve(import.meta.dir, "./helpers/fake-acp-agent.ts");

      const registered = registry.addLocalRuntime({
        id: "my-local-acp",
        displayName: "My Local ACP",
        command: process.execPath,
        args: [fakeAgent],
        env: { ANIMUS_TEST_MARKER: "1" },
      });
      expect(registered.source).toBe("local");
      expect(registered.installed).toBe(true);
      expect(registered.args).toEqual([fakeAgent]);

      const probe = await probeAcpRuntime({
        registry,
        harnessId: "my-local-acp",
        cwd: base,
        profileDir: join(base, "profiles", "my-local-acp"),
        env: process.env as Record<string, string>,
      });
      expect(probe.protocolVersion).toBe(1);
      expect(probe.agentInfo?.name).toBe("fake-acp-agent");
      expect(probe.capabilities.httpMcp).toBe(true);
      expect(probe.authenticated).toBe(true);

      expect(registry.removeLocalRuntime("my-local-acp")).toBe(true);
      expect(registry.removeLocalRuntime("my-local-acp")).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("probes default and model-specific ACP thought_level configOptions with labels", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-rt-think-"));
    try {
      const registry = new AcpRuntimeRegistry(join(base, "runtimes"), join(base, "runtimes.yaml"));
      const fakeAgent = resolve(import.meta.dir, "./helpers/fake-acp-agent.ts");

      registry.addLocalRuntime({
        id: "thinking-acp",
        displayName: "Thinking ACP",
        command: process.execPath,
        args: [fakeAgent],
        env: { ANIMUS_FAKE_ACP_CONFIG_OPTIONS: "1" },
      });

      const baseProbe = await probeAcpRuntime({
        registry,
        harnessId: "thinking-acp",
        cwd: base,
        profileDir: join(base, "profiles", "thinking-acp"),
        env: process.env as Record<string, string>,
      });
      expect(baseProbe.authenticated).toBe(true);
      expect(baseProbe.models.map((m) => m.id)).toEqual(["default-fast", "deep-thinker"]);
      const baseThinking = baseProbe.configOptions.find((o) => o.category === "thought_level");
      expect(baseThinking?.values).toEqual(["low", "medium", "high"]);
      expect(baseThinking?.options?.map((o) => o.name)).toEqual(["Low", "Medium", "High"]);

      const modelProbe = await probeAcpRuntime({
        registry,
        harnessId: "thinking-acp",
        cwd: base,
        profileDir: join(base, "profiles", "thinking-acp"),
        env: process.env as Record<string, string>,
        model: "deep-thinker",
      });
      const modelThinking = modelProbe.configOptions.find((o) => o.category === "thought_level");
      expect(modelThinking?.currentValue).toBe("high");
      expect(modelThinking?.values).toEqual(["low", "medium", "high", "xhigh"]);
      expect(modelThinking?.options?.map((o) => o.name)).toEqual([
        "Low",
        "Medium",
        "High",
        "Extra High",
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("rejects archive traversal and validates Antigravity CLI manifest strictly", () => {
    expect(() => validateArchiveEntryPaths(["antigravity", "bin/helper"])).not.toThrow();
    expect(() => validateArchiveEntryPaths(["../escape"])).toThrow(/path traversal/i);
    expect(() => validateArchiveEntryPaths(["/etc/passwd"])).toThrow(/absolute path/i);
    expect(() => validateArchiveEntryPaths(["C:\\Windows\\evil.exe"])).toThrow(/absolute path/i);

    const validSha512 = "a".repeat(128);
    expect(
      antigravityCliManifestSchema.safeParse({
        version: "1.5.21",
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.21-123/linux_amd64/cli_linux_amd64.tar.gz",
        sha512: validSha512,
      }).success,
    ).toBe(true);

    expect(
      antigravityCliManifestSchema.safeParse({
        version: "1.5.21",
        url: "https://evil.example.com/cli.tar.gz",
        sha512: validSha512,
      }).success,
    ).toBe(false);
  });

  test("TC-REG-01..05: persists enabled/disabled state across reloads without clobbering manifests, binaries, profiles, or discovery", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-rt-disable-"));
    try {
      const runtimesDir = join(base, "runtimes");
      const manifestPath = join(base, "runtimes.yaml");
      const fakeAgent = resolve(import.meta.dir, "./helpers/fake-acp-agent.ts");
      const registry = new AcpRuntimeRegistry(runtimesDir, manifestPath);

      // TC-REG-01: Default enabled state for builtin/uninstalled, local, and installed acp-registry
      expect(registry.getRuntimeInfo("opencode").enabled).toBe(true);
      expect(registry.listRuntimes().every((r) => r.enabled)).toBe(true);

      const registeredLocal = registry.addLocalRuntime({
        id: "my-local-acp",
        displayName: "My Local ACP",
        command: process.execPath,
        args: [fakeAgent],
        env: { ANIMUS_TEST_MARKER: "1" },
        thinkingConfigKey: "custom_thinking",
      });
      expect(registeredLocal.enabled).toBe(true);

      // Create installed acp-registry fixture ("claude-acp") and antigravity fixture
      writeFileSync(
        join(runtimesDir, "registry-cache.json"),
        JSON.stringify({
          version: "1.0.0",
          agents: [
            {
              id: "claude-acp",
              name: "Claude Agent ACP",
              version: "1.2.3",
              description: "Claude",
              distribution: {
                npx: { package: "@anthropic-ai/claude-acp", args: [], env: {} },
              },
            },
          ],
        }),
        "utf8",
      );

      const claudeBin = join(base, "claude-bin.ts");
      writeFileSync(claudeBin, `await import(${JSON.stringify(fakeAgent)});`, "utf8");
      const claudeDir = join(runtimesDir, "claude-acp", "1.2.3");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "installed.json"),
        JSON.stringify({
          id: "claude-acp",
          name: "Claude Agent ACP",
          version: "1.2.3",
          distribution: "binary",
          executablePath: claudeBin,
          args: ["--stdio"],
          env: { TEST_CLAUDE: "1" },
          installedAt: new Date().toISOString(),
        }),
        "utf8",
      );
      writeFileSync(
        join(runtimesDir, "claude-acp", "active.json"),
        JSON.stringify({ version: "1.2.3" }),
        "utf8",
      );

      const agyBin = join(base, "agy-bin.ts");
      writeFileSync(agyBin, `await import(${JSON.stringify(fakeAgent)});`, "utf8");
      const agyDir = join(runtimesDir, "antigravity", "2.0.0");
      mkdirSync(agyDir, { recursive: true });
      writeFileSync(
        join(agyDir, "installed.json"),
        JSON.stringify({
          id: "antigravity",
          name: "Google Antigravity CLI (latest agy acp)",
          version: "2.0.0",
          distribution: "antigravity-cli",
          executablePath: agyBin,
          args: ["acp"],
          env: {},
          installedAt: new Date().toISOString(),
        }),
        "utf8",
      );
      writeFileSync(
        join(runtimesDir, "antigravity", "active.json"),
        JSON.stringify({ version: "2.0.0" }),
        "utf8",
      );

      expect(registry.getRuntimeInfo("claude-acp").enabled).toBe(true);
      expect(registry.getRuntimeInfo("claude").enabled).toBe(true);
      expect(registry.getRuntimeInfo("antigravity").enabled).toBe(true);
      expect(registry.listInstalledOnly().every((r) => r.enabled)).toBe(true);

      // TC-REG-02: Capture discovery & profile marker, then disable & re-enable local runtime
      const profileDir = join(base, "profiles", "my-local-acp");
      mkdirSync(profileDir, { recursive: true });
      const profileMarker = join(profileDir, "state.txt");
      writeFileSync(profileMarker, "keep-me", "utf8");

      const cachedDiscovery = await syncAcpDiscovery({
        registry,
        harnessId: "my-local-acp",
        cwd: base,
        profileDir,
        env: process.env as Record<string, string>,
      });
      expect(cachedDiscovery.authenticated).toBe(true);

      const disabledLocal = registry.setRuntimeEnabled("my-local-acp", false);
      expect(disabledLocal.enabled).toBe(false);
      expect(disabledLocal.installed).toBe(true);

      // Simulate daemon restart by creating a new AcpRuntimeRegistry
      const reloaded = new AcpRuntimeRegistry(runtimesDir, manifestPath);
      const reloadedLocal = reloaded.getRuntimeInfo("my-local-acp");
      expect(reloadedLocal).toMatchObject({
        id: "my-local-acp",
        installed: true,
        enabled: false,
        source: "local",
        version: "local",
        displayName: "My Local ACP",
        args: [fakeAgent],
        env: { ANIMUS_TEST_MARKER: "1" },
      });
      expect(reloadedLocal.manifest.thinkingConfigKey).toBe("custom_thinking");
      expect(reloaded.listRuntimes().find((r) => r.id === "my-local-acp")?.enabled).toBe(false);
      expect(reloaded.listInstalledOnly().find((r) => r.id === "my-local-acp")?.enabled).toBe(
        false,
      );
      expect(readFileSync(profileMarker, "utf8")).toBe("keep-me");
      expect(readAcpDiscovery(reloaded, reloadedLocal)).toEqual(cachedDiscovery);

      const reEnabledLocal = reloaded.setRuntimeEnabled("my-local-acp", true);
      expect(reEnabledLocal.enabled).toBe(true);
      const reloadedAfterEnable = new AcpRuntimeRegistry(runtimesDir, manifestPath);
      const localAfterEnable = reloadedAfterEnable.getRuntimeInfo("my-local-acp");
      expect(localAfterEnable.enabled).toBe(true);
      expect(localAfterEnable.args).toEqual([fakeAgent]);
      expect(localAfterEnable.env).toEqual({ ANIMUS_TEST_MARKER: "1" });
      expect(localAfterEnable.manifest.thinkingConfigKey).toBe("custom_thinking");
      expect(readAcpDiscovery(reloadedAfterEnable, localAfterEnable)).toEqual(cachedDiscovery);

      // TC-REG-03: Disable & re-enable acp-registry (via alias "claude") and antigravity without deleting binaries
      reloadedAfterEnable.setRuntimeEnabled("claude", false);
      reloadedAfterEnable.setRuntimeEnabled("antigravity", false);

      const reloadedRegistry = new AcpRuntimeRegistry(runtimesDir, manifestPath);
      const claudeDisabled = reloadedRegistry.getRuntimeInfo("claude-acp");
      expect(claudeDisabled).toMatchObject({
        id: "claude-acp",
        installed: true,
        enabled: false,
        source: "acp-registry",
        version: "1.2.3",
        executablePath: claudeBin,
        args: ["--stdio"],
      });
      expect(reloadedRegistry.getRuntimeInfo("claude").enabled).toBe(false);
      expect(existsSync(claudeBin)).toBe(true);
      expect(existsSync(join(claudeDir, "installed.json"))).toBe(true);

      const agyDisabled = reloadedRegistry.getRuntimeInfo("antigravity");
      expect(agyDisabled).toMatchObject({
        id: "antigravity",
        installed: true,
        enabled: false,
        source: "antigravity-cli",
        version: "2.0.0",
        executablePath: agyBin,
      });
      expect(agyDisabled.manifest.thinkingConfigKey).toBe("thought_level");
      expect(agyDisabled.manifest.isolationArgs).toEqual([
        "--include-default-customizations=false",
      ]);
      expect(existsSync(agyBin)).toBe(true);

      reloadedRegistry.setRuntimeEnabled("claude", true);
      reloadedRegistry.setRuntimeEnabled("antigravity", true);
      expect(reloadedRegistry.getRuntimeInfo("claude-acp").enabled).toBe(true);
      expect(reloadedRegistry.getRuntimeInfo("antigravity").enabled).toBe(true);
      const parsedYaml = parseYaml(readFileSync(manifestPath, "utf8")) as {
        runtimes?: Record<string, Record<string, unknown>>;
      };
      expect(parsedYaml.runtimes?.["claude-acp"]).toBeUndefined();
      expect(parsedYaml.runtimes?.["antigravity"]).toBeUndefined();

      // TC-REG-04: Removing a disabled local runtime cleans up its entry
      reloadedRegistry.setRuntimeEnabled("my-local-acp", false);
      expect(reloadedRegistry.removeLocalRuntime("my-local-acp")).toBe(true);
      expect(reloadedRegistry.listRuntimes().some((r) => r.id === "my-local-acp")).toBe(false);
      const parsedAfterRemove = parseYaml(readFileSync(manifestPath, "utf8")) as {
        runtimes?: Record<string, unknown>;
      };
      expect(parsedAfterRemove.runtimes?.["my-local-acp"]).toBeUndefined();

      // TC-REG-05: Unknown and uninstalled runtimes reject cleanly
      expect(() => reloadedRegistry.setRuntimeEnabled("does-not-exist", false)).toThrow(
        /Unknown ACP harness/,
      );
      expect(() => reloadedRegistry.setRuntimeEnabled("opencode", false)).toThrow(/not installed/i);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("TC-ACP-01..04: runAcpPrompt, probeAcpRuntime, and authenticateAcpRuntime hard-block disabled providers and restore when re-enabled", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-acp-block-"));
    try {
      const registry = new AcpRuntimeRegistry(join(base, "runtimes"), join(base, "runtimes.yaml"));
      const launchLog = join(base, "launches.log");
      const authFile = join(base, "auth-token");
      const fakeAgent = resolve(import.meta.dir, "./helpers/fake-acp-agent.ts");
      const wrapperScript = join(base, "agent-wrapper.ts");
      writeFileSync(
        wrapperScript,
        `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(launchLog)}, "spawn\\n");
await import(${JSON.stringify(fakeAgent)});`,
        "utf8",
      );

      registry.addLocalRuntime({
        id: "guarded-acp",
        displayName: "Guarded ACP",
        command: process.execPath,
        args: [wrapperScript],
        env: { ANIMUS_FAKE_ACP_AUTH_FILE: authFile },
      });

      registry.setRuntimeEnabled("guarded-acp", false);

      const permissionEvaluator = new PermissionEvaluator({
        profile: "workspace_write",
        overrides: {
          allow_write: [],
          deny_write: [],
          allow_commands: [],
          deny_commands: [],
          ask_commands: [],
        },
        worktreePath: base,
        artifactCaptureDir: base,
      });

      await expect(
        runAcpPrompt({
          registry,
          harnessId: "guarded-acp",
          model: "default",
          thinkingLevel: "low",
          harnessOptions: {},
          cwd: base,
          isolatedHomeDir: join(base, "isolated"),
          inheritHostMcps: false,
          env: process.env as Record<string, string>,
          builtinMcp: {
            name: "animus",
            httpUrl: "http://127.0.0.1:1/mcp",
            bearerToken: "tok",
            stdioBridgeCommand: process.execPath,
            stdioBridgeArgs: [],
          },
          extraMcps: [],
          promptText: "DIRECT_STEER_FIXTURE",
          permissionEvaluator,
          onPermissionAsk: async () => ({ approved: false }),
          onEvent: () => {},
        }),
      ).rejects.toThrow(/Provider "guarded-acp" is disabled\. Enable it in Settings → Providers\./);

      await expect(
        probeAcpRuntime({
          registry,
          harnessId: "guarded-acp",
          cwd: base,
          profileDir: join(base, "profile"),
          env: process.env as Record<string, string>,
        }),
      ).rejects.toThrow(/Provider "guarded-acp" is disabled\. Enable it in Settings → Providers\./);

      await expect(
        authenticateAcpRuntime({
          registry,
          harnessId: "guarded-acp",
          profileDir: join(base, "profile"),
          env: process.env as Record<string, string>,
        }),
      ).rejects.toThrow(/Provider "guarded-acp" is disabled\. Enable it in Settings → Providers\./);

      // Child process must never be spawned while disabled
      expect(existsSync(launchLog)).toBe(false);

      // Re-enabling restores authenticate, probe, and prompt
      registry.setRuntimeEnabled("guarded-acp", true);

      const authRes = await authenticateAcpRuntime({
        registry,
        harnessId: "guarded-acp",
        profileDir: join(base, "profile"),
        env: process.env as Record<string, string>,
      });
      expect(authRes.methodId).toBe("fixture-login");

      const probeRes = await probeAcpRuntime({
        registry,
        harnessId: "guarded-acp",
        cwd: base,
        profileDir: join(base, "profile"),
        env: process.env as Record<string, string>,
      });
      expect(probeRes.authenticated).toBe(true);

      const promptRes = await runAcpPrompt({
        registry,
        harnessId: "guarded-acp",
        model: "default",
        thinkingLevel: "low",
        harnessOptions: {},
        cwd: base,
        isolatedHomeDir: join(base, "isolated"),
        inheritHostMcps: false,
        env: { PATH: process.env["PATH"] ?? "", ANIMUS_AGENT_ID: "orchestrator" },
        builtinMcp: {
          name: "animus",
          httpUrl: "http://127.0.0.1:1/mcp",
          bearerToken: "tok",
          stdioBridgeCommand: process.execPath,
          stdioBridgeArgs: [],
        },
        extraMcps: [],
        promptText: "DIRECT_STEER_FIXTURE",
        permissionEvaluator,
        onPermissionAsk: async () => ({ approved: false }),
        onEvent: () => {},
      });
      expect(promptRes.stopReason).toBe("end_turn");
      expect(readFileSync(launchLog, "utf8").trim().split("\n")).toHaveLength(3);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("TC-ACP-05: ControlChatEngine falls back past disabled default and rejects locked/explicit disabled providers", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "animus-chat-disabled-"));
    try {
      const paths = resolveAnimusPaths(homeDir);
      ensureAnimusDirs(paths);

      const p1Log = join(homeDir, "p1.log");
      const p2Log = join(homeDir, "p2.log");
      const fakeAgent = resolve(import.meta.dir, "./helpers/fake-acp-agent.ts");
      const p1Script = join(homeDir, "p1.ts");
      const p2Script = join(homeDir, "p2.ts");
      writeFileSync(
        p1Script,
        `import { appendFileSync } from "node:fs";
process.env["ANIMUS_AGENT_ID"] = "orchestrator";
appendFileSync(${JSON.stringify(p1Log)}, "1\\n");
await import(${JSON.stringify(fakeAgent)});`,
        "utf8",
      );
      writeFileSync(
        p2Script,
        `import { appendFileSync } from "node:fs";
process.env["ANIMUS_AGENT_ID"] = "orchestrator";
appendFileSync(${JSON.stringify(p2Log)}, "2\\n");
await import(${JSON.stringify(fakeAgent)});`,
        "utf8",
      );

      const runtimeRegistry = new AcpRuntimeRegistry(paths.runtimesDir, paths.runtimesManifestPath);
      runtimeRegistry.addLocalRuntime({ id: "p1", command: process.execPath, args: [p1Script] });
      runtimeRegistry.addLocalRuntime({ id: "p2", command: process.execPath, args: [p2Script] });
      new UserConfigStore(paths.userConfigPath).update({
        defaults: { orchestrator_harness: "p1" },
      });

      const animusDb = openAnimusDb(paths.dbPath);
      const credentials = new CredentialStore(paths.credentialsPath);
      const engine = new RunEngine({
        paths,
        animusDb,
        artifacts: new ArtifactStore(animusDb, paths.artifactsDir),
        credentials,
        runtimeRegistry,
        worktrees: new GitWorktreeManager(paths.worktreesDir),
        hooks: new WorkspaceHookSupervisor(),
        mcpRegistry: new McpSessionRegistry(),
        notifier: new OperatorNotifier(false),
        retroStore: new RetrospectiveStore(animusDb),
        getDaemonBaseUrl: () => "http://127.0.0.1:1",
        getMcpBridgeSpawn: () => ({ command: process.execPath, args: [] }),
      });

      const controlChat = new ControlChatEngine({
        animusDb,
        paths,
        engine,
        runtimeRegistry,
        credentials,
        controlMcpRegistry: new ControlChatMcpRegistry(),
        getDaemonBaseUrl: () => "http://127.0.0.1:1",
        getMcpBridgeSpawn: () => ({ command: process.execPath, args: [] }),
      });

      // Disable default p1
      runtimeRegistry.setRuntimeEnabled("p1", false);

      // New chat without explicit harnessId falls back to p2
      const fallbackChat = controlChat.createChat({ title: "Fallback chat" });
      await controlChat.sendMessage({
        chatId: fallbackChat.id,
        text: "DIRECT_STEER_FIXTURE",
        onEvent: () => {},
      });
      expect(controlChat.getChat(fallbackChat.id)?.chat.harnessId).toBe("p2");
      expect(existsSync(p1Log)).toBe(false);
      expect(existsSync(p2Log)).toBe(true);

      // Explicit harnessId "p1" or locked chat to "p1" is rejected
      const explicitChat = controlChat.createChat({ title: "Locked p1" });
      await expect(
        controlChat.sendMessage({
          chatId: explicitChat.id,
          harnessId: "p1",
          text: "Should fail",
          onEvent: () => {},
        }),
      ).rejects.toThrow(/Provider "p1" is disabled/);

      const lockedChat = controlChat.createChat({ title: "Pre-locked p1", harnessId: "p1" });
      await expect(
        controlChat.sendMessage({
          chatId: lockedChat.id,
          text: "Should fail",
          onEvent: () => {},
        }),
      ).rejects.toThrow(/Provider "p1" is disabled/);
      expect(existsSync(p1Log)).toBe(false);

      // Disabling all providers yields explicit actionable error
      runtimeRegistry.setRuntimeEnabled("p2", false);
      const allDisabledChat = controlChat.createChat({ title: "No providers" });
      await expect(
        controlChat.sendMessage({
          chatId: allDisabledChat.id,
          text: "No providers",
          onEvent: () => {},
        }),
      ).rejects.toThrow(/All installed ACP Providers are disabled/);
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
