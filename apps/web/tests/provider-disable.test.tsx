import { describe, expect, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import * as React from "react";
import { act } from "react";

import type { AnimusAgentConfig, AnimusProviderInfo } from "../src/lib/animus-client";
import { renderWithQuery, setInputValue, useChromeDomHarness } from "./dom-test-harness";

const { ThemeProvider } = await import("../src/components/theme-provider");
const { UserSettingsDialog } = await import("../src/components/factory-shell/user-settings-dialog");
const { ChatProviderModelPicker, isAvailableChatProvider, resolveDefaultChatProviderId } =
  await import("../src/components/factory-shell/chat-model-pickers");
const { AgentEditorDialog, partitionAgentProviders } =
  await import("../src/components/factory-shell/agent-editor-dialog");
const { animusClient } = await import("../src/lib/animus-client");
const { animusKeys } = await import("../src/lib/animus-queries");

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchInterval: false,
      },
      mutations: { retry: false },
    },
  });
}

function makeProvider(overrides: Partial<AnimusProviderInfo> & { id: string }): AnimusProviderInfo {
  return {
    canonicalId: overrides.id,
    displayName: overrides.displayName ?? overrides.id,
    version: "1.2.3",
    installed: true,
    enabled: true,
    executablePath: `/usr/local/bin/${overrides.id}`,
    args: ["acp"],
    source: "acp-registry",
    ...overrides,
  };
}

function makeAgent(harness: string): AnimusAgentConfig {
  return {
    id: "dev",
    name: "Developer",
    description: "Implements tasks",
    harness,
    model: "default",
    thinking_level: "medium",
    harness_options: {},
    permission_profile: "workspace_write",
    permissions: {
      allow_write: [],
      deny_write: [],
      allow_commands: [],
      deny_commands: [],
      ask_commands: [],
    },
    skills: [],
    mcps: [],
    inherit_host_mcps: false,
    context: [],
    require_approval: false,
    can_escalate: false,
    systemPrompt: "Implement features cleanly.",
  };
}

function seedSettingsClient(
  providersInstalled: AnimusProviderInfo[],
  providersCatalog: AnimusProviderInfo[] = providersInstalled,
) {
  const client = createTestQueryClient();
  client.setQueryData(animusKeys.health, {
    ok: true,
    pid: 1234,
    homeDir: "/tmp/.animus",
    version: "0.1.0",
  });
  client.setQueryData(animusKeys.providers(false), providersInstalled);
  client.setQueryData(animusKeys.providers(true), providersCatalog);
  client.setQueryData(animusKeys.secrets, { keys: [] });
  client.setQueryData(animusKeys.onboarding, {
    needsSetup: false,
    userConfig: {
      version: 1,
      defaults: {
        orchestrator_harness: providersInstalled[0]?.id ?? "claude-acp",
        orchestrator_model: "default",
        orchestrator_thinking_level: "low",
        worker_harness: providersInstalled[0]?.id ?? "claude-acp",
        worker_model: "default",
        worker_thinking_level: "medium",
        merge_mode: "auto_when_verified",
        preset: "full-sdlc",
      },
      daemon: { autostart_systemd: false },
    },
    host: {
      git: { available: true, version: "2.48.0" },
      gh: { available: true, authenticated: true, version: "2.65.0" },
      systemdUser: { available: false },
      localAcpCandidates: [],
    },
    systemd: { installed: false, statusSummary: "Unavailable" },
    runtimes: providersInstalled.filter((p) => p.installed),
    factoriesCount: 1,
  });
  return client;
}

describe("UserSettingsDialog -> Minimal Provider Cards & Disable Toggle", () => {
  useChromeDomHarness();

  test("TC-UI-CARD-01 & TC-UI-CARD-02: omits source badge and executablePath, preserves discovery box and local/custom remove buttons", async () => {
    const providers: AnimusProviderInfo[] = [
      makeProvider({
        id: "claude-acp",
        displayName: "Claude Agent ACP",
        source: "acp-registry",
        version: "1.2.3",
        executablePath: "/usr/local/bin/claude-acp",
        discovery: {
          harnessId: "claude-acp",
          canonicalId: "claude-acp",
          source: "acp-registry",
          executablePath: "/usr/local/bin/claude-acp",
          args: [],
          protocolVersion: 1,
          agentInfo: { name: "Claude Agent", version: "1.2.3" },
          capabilities: { loadSession: true, httpMcp: true, sseMcp: false, imagePrompt: true },
          authMethods: [],
          authenticated: true,
          models: [
            { id: "sonnet-4", name: "Sonnet 4" },
            { id: "opus-4", name: "Opus 4" },
          ],
          configOptions: [],
        },
      }),
      makeProvider({
        id: "antigravity",
        displayName: "Google Antigravity CLI",
        source: "antigravity-cli",
        version: "2.0.0",
        executablePath: "/opt/antigravity/agy",
      }),
      makeProvider({
        id: "my-local",
        displayName: "My Local ACP",
        source: "local",
        version: "local",
        executablePath: "/home/user/bin/my-local-acp",
      }),
      makeProvider({
        id: "my-custom",
        displayName: "My Custom ACP",
        source: "custom",
        version: "0.9.0",
        executablePath: "/opt/custom/acp",
      }),
    ];

    const client = seedSettingsClient(providers);
    const view = await renderWithQuery(
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
        <UserSettingsDialog open onOpenChange={() => {}} defaultSection="providers" />
      </ThemeProvider>,
      client,
    );

    try {
      const text = document.body.textContent ?? "";

      // Essential details & discovery box preserved
      expect(text).toContain("claude-acp");
      expect(text).toContain("installed · 1.2.3");
      expect(text).toContain("Claude Agent ACP");
      expect(text).toContain("Claude Agent 1.2.3");
      expect(text).toContain("Authenticated");
      expect(text).toContain("HTTP MCP: yes");
      expect(text).toContain("sonnet-4");
      expect(text).toContain("opus-4");
      expect(text).toContain("Google Antigravity CLI");
      expect(text).toContain("My Local ACP");
      expect(text).toContain("My Custom ACP");

      // Source badges and executable paths omitted
      expect(text).not.toContain("/usr/local/bin/claude-acp");
      expect(text).not.toContain("/opt/antigravity/agy");
      expect(text).not.toContain("/home/user/bin/my-local-acp");
      expect(text).not.toContain("/opt/custom/acp");

      const badgeTexts = Array.from(document.body.querySelectorAll('[data-slot="badge"]')).map(
        (el) => el.textContent?.trim(),
      );
      expect(badgeTexts).not.toContain("acp-registry");
      expect(badgeTexts).not.toContain("antigravity-cli");
      expect(badgeTexts).not.toContain("local");
      expect(badgeTexts).not.toContain("custom");
      expect(badgeTexts).not.toContain("builtin");

      // TC-UI-CARD-02: Trash remove button present for local & custom only
      expect(document.body.querySelector('button[aria-label="Remove my-local"]')).not.toBeNull();
      expect(document.body.querySelector('button[aria-label="Remove my-custom"]')).not.toBeNull();
      expect(document.body.querySelector('button[aria-label="Remove claude-acp"]')).toBeNull();
      expect(document.body.querySelector('button[aria-label="Remove antigravity"]')).toBeNull();
    } finally {
      client.clear();
      await view.cleanup();
    }
  });

  test("TC-UI-CARD-03 & TC-UI-CARD-04: renders accessible Switch, toggles enabled state, invalidates queries, and styles disabled cards", async () => {
    const enabledProv = makeProvider({
      id: "claude-acp",
      displayName: "Claude Agent ACP",
      source: "acp-registry",
      enabled: true,
    });
    const disabledProv = makeProvider({
      id: "local-disabled",
      displayName: "Local Disabled",
      source: "local",
      version: "local",
      enabled: false,
      discovery: {
        harnessId: "local-disabled",
        canonicalId: "local-disabled",
        source: "local",
        executablePath: "/bin/local",
        args: [],
        protocolVersion: 1,
        agentInfo: { name: "Local Agent", version: "0.1.0" },
        capabilities: { loadSession: false, httpMcp: false, sseMcp: false, imagePrompt: false },
        authMethods: [],
        authenticated: true,
        models: [{ id: "local-m1", name: "Local M1" }],
        configOptions: [],
      },
    });
    const uninstalledProv = makeProvider({
      id: "opencode",
      displayName: "OpenCode ACP",
      source: "acp-registry",
      installed: false,
      enabled: true,
      executablePath: null,
    });

    const client = seedSettingsClient(
      [enabledProv, disabledProv],
      [enabledProv, disabledProv, uninstalledProv],
    );
    let resolveCatalogFetch: (() => void) | null = null;
    const catalogFetched = new Promise<void>((r) => {
      resolveCatalogFetch = r;
    });
    const listSpy = spyOn(animusClient, "listProviders").mockImplementation(async (all) => {
      if (all) {
        resolveCatalogFetch?.();
        return [enabledProv, disabledProv, uninstalledProv];
      }
      return [enabledProv, disabledProv];
    });
    const toggleSpy = spyOn(animusClient, "setProviderEnabled").mockResolvedValue({
      runtime: { ...enabledProv, enabled: false },
    });
    const invalidateSpy = spyOn(client, "invalidateQueries");

    const view = await renderWithQuery(
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
        <UserSettingsDialog open onOpenChange={() => {}} defaultSection="providers" />
      </ThemeProvider>,
      client,
    );

    try {
      const enabledSwitch = document.body.querySelector(
        '[role="switch"][aria-label="Enable claude-acp"]',
      ) as HTMLElement | null;
      const disabledSwitch = document.body.querySelector(
        '[role="switch"][aria-label="Enable local-disabled"]',
      ) as HTMLElement | null;
      expect(enabledSwitch).not.toBeNull();
      expect(disabledSwitch).not.toBeNull();
      expect(enabledSwitch?.getAttribute("aria-checked")).toBe("true");
      expect(disabledSwitch?.getAttribute("aria-checked")).toBe("false");
      expect(enabledSwitch?.className).toContain("after:hidden");
      expect(enabledSwitch?.className).toContain("after:pointer-events-none");

      // TC-UI-CARD-04: Disabled card has muted state, disabled badge, disabled Sync/Log in, preserved discovery & Remove button
      const disabledCard = document.body.querySelector('[data-disabled="true"]');
      expect(disabledCard).not.toBeNull();
      expect(disabledCard?.textContent).toContain("disabled");
      expect(disabledCard?.textContent).toContain("Local Agent 0.1.0");
      expect(disabledCard?.textContent).toContain("local-m1");

      const disabledButtons = Array.from(disabledCard!.querySelectorAll("button"));
      const syncBtn = disabledButtons.find((b) => b.textContent?.trim() === "Sync");
      const loginBtn = disabledButtons.find((b) => b.textContent?.trim() === "Log in");
      const removeBtn = disabledCard!.querySelector(
        'button[aria-label="Remove local-disabled"]',
      ) as HTMLButtonElement | null;
      expect(syncBtn?.disabled).toBe(true);
      expect(loginBtn?.disabled).toBe(true);
      expect(removeBtn?.disabled).toBe(false);

      // Toggle claude-acp off
      await act(async () => {
        enabledSwitch?.click();
        await Promise.resolve();
      });
      expect(toggleSpy).toHaveBeenCalledWith("claude-acp", false);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: animusKeys.providerLists });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: animusKeys.onboarding });

      // Error handling on rejected toggle
      toggleSpy.mockRejectedValueOnce(new Error("Daemon offline"));
      await act(async () => {
        disabledSwitch?.click();
        await Promise.resolve();
      });
      expect(toggleSpy).toHaveBeenCalledWith("local-disabled", true);

      // Show full catalog -> uninstalled entry renders Install without a provider switch
      const catalogLabel = Array.from(document.body.querySelectorAll("label")).find((el) =>
        el.textContent?.includes("Show full catalog"),
      );
      const catalogSwitch = catalogLabel?.parentElement?.querySelector('[role="switch"]') as
        | HTMLElement
        | undefined;
      expect(catalogSwitch).toBeDefined();
      await act(async () => {
        catalogSwitch?.click();
      });
      await act(async () => {
        await catalogFetched;
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain("OpenCode ACP");
      expect(document.body.textContent).toContain("not installed");
      expect(
        document.body.querySelector('[role="switch"][aria-label="Enable opencode"]'),
      ).toBeNull();
    } finally {
      listSpy.mockRestore();
      toggleSpy.mockRestore();
      invalidateSpy.mockRestore();
      client.clear();
      await view.cleanup();
    }
  });
});

describe("Downstream Pickers Exclude Disabled Providers", () => {
  useChromeDomHarness();

  const provEnabled = makeProvider({
    id: "prov-enabled",
    displayName: "Enabled Provider",
    enabled: true,
    discovery: {
      harnessId: "prov-enabled",
      canonicalId: "prov-enabled",
      source: "acp-registry",
      executablePath: "/bin/enabled",
      args: [],
      protocolVersion: 1,
      agentInfo: { name: "Enabled", version: "1.0.0" },
      capabilities: { loadSession: true, httpMcp: true, sseMcp: false, imagePrompt: false },
      authMethods: [],
      authenticated: true,
      models: [{ id: "m1", name: "Enabled Model" }],
      configOptions: [],
    },
  });

  const provDisabled = makeProvider({
    id: "prov-disabled",
    displayName: "Disabled Provider",
    enabled: false,
    discovery: {
      harnessId: "prov-disabled",
      canonicalId: "prov-disabled",
      source: "acp-registry",
      executablePath: "/bin/disabled",
      args: [],
      protocolVersion: 1,
      agentInfo: { name: "Disabled", version: "1.0.0" },
      capabilities: { loadSession: true, httpMcp: true, sseMcp: false, imagePrompt: false },
      authMethods: [],
      authenticated: true,
      models: [{ id: "secret-disabled-model", name: "Secret Disabled Model" }],
      configOptions: [],
    },
  });

  const provUnauth = makeProvider({
    id: "prov-unauth",
    displayName: "Unauth Provider",
    enabled: true,
    discovery: {
      harnessId: "prov-unauth",
      canonicalId: "prov-unauth",
      source: "acp-registry",
      executablePath: "/bin/unauth",
      args: [],
      protocolVersion: 1,
      agentInfo: { name: "Unauth", version: "1.0.0" },
      capabilities: { loadSession: false, httpMcp: false, sseMcp: false, imagePrompt: false },
      authMethods: [{ id: "oauth", name: "OAuth" }],
      authenticated: false,
      models: [{ id: "m2", name: "Unauth Model" }],
      configOptions: [],
    },
  });

  test("TC-PICK-01 & TC-PICK-02: Chat picker and defaultProviderId exclude disabled providers and render empty state gracefully", async () => {
    expect(isAvailableChatProvider(provEnabled)).toBe(true);
    expect(isAvailableChatProvider(provDisabled)).toBe(false);
    expect(isAvailableChatProvider(provUnauth)).toBe(false);

    // TC-PICK-02: defaultProviderId fallback
    expect(resolveDefaultChatProviderId("prov-disabled", [provEnabled])).toBe("prov-enabled");
    expect(resolveDefaultChatProviderId("prov-disabled", [])).toBe("");

    const client = createTestQueryClient();
    const view = await renderWithQuery(
      <ChatProviderModelPicker
        providers={[provEnabled, provDisabled, provUnauth]}
        providerId="prov-enabled"
        modelId="m1"
        lockProvider={false}
        onSelect={() => {}}
      />,
      client,
    );

    try {
      const trigger = document.body.querySelector(
        'button[aria-label="Select provider and model"]',
      ) as HTMLButtonElement | null;
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger?.click();
      });

      const popoverText = document.body.textContent ?? "";
      expect(popoverText).toContain("Enabled Provider");
      expect(popoverText).not.toContain("Disabled Provider");

      const searchInput = document.body.querySelector(
        'input[aria-label="Search all models"]',
      ) as HTMLInputElement | null;
      expect(searchInput).not.toBeNull();
      await act(async () => {
        setInputValue(searchInput!, "secret-disabled-model");
      });
      expect(document.body.textContent).toContain("No matching models found.");
      expect(document.body.textContent).not.toContain("Secret Disabled Model");
    } finally {
      client.clear();
      await view.cleanup();
    }

    // All providers disabled -> graceful empty state
    const emptyClient = createTestQueryClient();
    const emptyView = await renderWithQuery(
      <ChatProviderModelPicker
        providers={[provDisabled]}
        providerId=""
        modelId="default"
        lockProvider={false}
        onSelect={() => {}}
      />,
      emptyClient,
    );
    try {
      const trigger = document.body.querySelector(
        'button[aria-label="Select provider and model"]',
      ) as HTMLButtonElement | null;
      await act(async () => {
        trigger?.click();
      });
      expect(document.body.textContent).toContain(
        "No available providers. Configure one in Settings → Providers.",
      );
    } finally {
      emptyClient.clear();
      await emptyView.cleanup();
    }
  });

  test("TC-PICK-03: AgentEditorDialog excludes disabled providers, warns on disabled legacy harness, and handles all-disabled state", async () => {
    const partitioned = partitionAgentProviders([provEnabled, provDisabled]);
    expect(partitioned.installedProviders.map((p) => p.id)).toEqual(["prov-enabled"]);
    expect(partitioned.disabledProviders.map((p) => p.id)).toEqual(["prov-disabled"]);

    // Scenario A & B: Existing agent referencing disabled provider
    const client = createTestQueryClient();
    const view = await renderWithQuery(
      <AgentEditorDialog
        open
        onOpenChange={() => {}}
        factoryId="fac_demo"
        agent={makeAgent("prov-disabled")}
        isNew={false}
        orchestratorId="orchestrator"
        installedProviders={partitioned.installedProviders}
        disabledProviders={partitioned.disabledProviders}
        availableSkillItems={[]}
        configuredMcpNames={[]}
        contextDocsDetected={[]}
        autoLearnings={[]}
      />,
      client,
    );

    try {
      const modelTab = Array.from(document.body.querySelectorAll('[role="tab"]')).find((el) =>
        el.textContent?.includes("Model & Permissions"),
      ) as HTMLElement | undefined;
      expect(modelTab).toBeDefined();
      await act(async () => {
        modelTab?.click();
      });

      const trigger = Array.from(document.body.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Disabled Provider (prov-disabled)"),
      );
      expect(trigger).toBeDefined();
      expect(trigger?.textContent).toContain("Disabled");
      expect(trigger?.textContent).not.toContain("Not installed");

      await act(async () => {
        trigger?.click();
      });

      const optionTexts = Array.from(document.body.querySelectorAll('[role="option"]')).map(
        (el) => el.textContent ?? "",
      );
      expect(optionTexts.some((t) => t.includes("Enabled Provider"))).toBe(true);
      expect(optionTexts.some((t) => t.includes("Disabled Provider"))).toBe(false);
    } finally {
      client.clear();
      await view.cleanup();
    }

    // Scenario C: All providers disabled on a new agent
    const allDisabledClient = createTestQueryClient();
    const allDisabledView = await renderWithQuery(
      <AgentEditorDialog
        open
        onOpenChange={() => {}}
        factoryId="fac_demo"
        agent={makeAgent("")}
        isNew
        orchestratorId="orchestrator"
        installedProviders={[]}
        disabledProviders={[provDisabled]}
        availableSkillItems={[]}
        configuredMcpNames={[]}
        contextDocsDetected={[]}
        autoLearnings={[]}
      />,
      allDisabledClient,
    );

    try {
      const modelTab = Array.from(document.body.querySelectorAll('[role="tab"]')).find((el) =>
        el.textContent?.includes("Model & Permissions"),
      ) as HTMLElement | undefined;
      await act(async () => {
        modelTab?.click();
      });

      expect(document.body.textContent).toContain(
        "All installed providers are disabled. Enable one in Settings → Providers.",
      );
    } finally {
      allDisabledClient.clear();
      await allDisabledView.cleanup();
    }

    // Scenario D: Editing a custom-profile reviewer preserves allow_pr_review and context_mode
    const saveCalls: Array<Record<string, unknown>> = [];
    const saveSpy = spyOn(animusClient, "saveAgent").mockImplementation(
      async (_factoryId, _agentId, body) => {
        saveCalls.push(body);
        return { config: { agents: {}, playbooks: {}, triggers: [] } } as never;
      },
    );
    const reviewerAgent: AnimusAgentConfig = {
      ...makeAgent("prov-enabled"),
      id: "reviewer",
      name: "Code Reviewer",
      context_mode: "fresh",
      permission_profile: "custom",
      permissions: {
        allow_write: [],
        deny_write: [],
        allow_commands: [],
        deny_commands: [],
        ask_commands: [],
        allow_preview: false,
        allow_pr_review: true,
        tools: { read: true, write: false, execute: true, fetch: false, mcp: true },
      },
    };
    const saveClient = createTestQueryClient();
    const saveView = await renderWithQuery(
      <AgentEditorDialog
        open
        onOpenChange={() => {}}
        factoryId="fac_demo"
        agent={reviewerAgent}
        isNew={false}
        orchestratorId="orchestrator"
        installedProviders={[provEnabled]}
        disabledProviders={[]}
        availableSkillItems={[]}
        configuredMcpNames={[]}
        contextDocsDetected={[]}
        autoLearnings={[]}
      />,
      saveClient,
    );

    try {
      const saveBtn = Array.from(document.body.querySelectorAll('button[type="submit"]')).find(
        (btn) => btn.textContent?.includes("Save Agent"),
      ) as HTMLButtonElement | undefined;
      expect(saveBtn).toBeDefined();
      await act(async () => {
        saveBtn?.click();
      });
      expect(saveCalls).toHaveLength(1);
      const saved = saveCalls[0]!;
      expect(saved["context_mode"]).toBe("fresh");
      expect((saved["permissions"] as Record<string, unknown>)["allow_pr_review"]).toBe(true);
    } finally {
      saveSpy.mockRestore();
      saveClient.clear();
      await saveView.cleanup();
    }
  });
});
