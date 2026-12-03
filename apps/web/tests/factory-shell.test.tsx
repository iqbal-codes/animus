import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient } from "@tanstack/react-query";
import * as React from "react";
import { act, useId, useState } from "react";

import { Button } from "@animus/ui/components/button";
import { Form, useAppForm } from "@animus/ui/components/form";
import { SidebarProvider } from "@animus/ui/components/sidebar";

import { renderWithQuery, setInputValue, useChromeDomHarness } from "./dom-test-harness";

const { ThemeProvider } = await import("../src/components/theme-provider");
const { FactoryAppShell } = await import("../src/components/factory-shell/factory-app-shell");
const { FactorySidebar } = await import("../src/components/factory-shell/factory-sidebar");
const { FactoryTopbar } = await import("../src/components/factory-shell/factory-topbar");
const { FactoryTopbarActions, FactoryTopbarProvider, useFactoryTopbarTitle } =
  await import("../src/components/factory-shell/factory-topbar-context");
const { UserSettingsDialog } = await import("../src/components/factory-shell/user-settings-dialog");
const { animusClient } = await import("../src/lib/animus-client");
const { animusKeys } = await import("../src/lib/animus-queries");

function createSeededQueryClient() {
  const client = new QueryClient({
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

  client.setQueryData(animusKeys.health, {
    ok: true,
    pid: 1234,
    homeDir: "/tmp/.animus",
    version: "0.1.0",
  });
  client.setQueryData(animusKeys.factories, [
    {
      id: "fac_demo",
      name: "demo-repo",
      repoPath: "/tmp/demo-repo",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
  client.setQueryData(animusKeys.inbox(), [
    {
      approvalId: "apr_1",
      runId: "run_123",
      factoryId: "fac_demo",
      factoryName: "demo-repo",
      type: "escalation",
      category: "requirements",
      title: "Confirm retry policy",
      prompt: "Should webhook retries use exponential backoff?",
      options: ["Yes", "No"],
      recommended: "Yes",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      approvalId: "apr_2",
      runId: "run_124",
      factoryId: "fac_demo",
      factoryName: "demo-repo",
      type: "approval",
      category: "merge",
      title: "Approve PR merge",
      prompt: "Merge PR #42?",
      options: [],
      recommended: null,
      createdAt: "2026-01-01T00:05:00.000Z",
    },
  ]);
  client.setQueryData(animusKeys.proposals(), []);
  client.setQueryData(animusKeys.runs(undefined, "interrupted"), []);
  client.setQueryData(animusKeys.runs(), []);
  client.setQueryData(animusKeys.providers(false), []);
  client.setQueryData(animusKeys.secrets, { keys: [] });
  client.setQueryData(animusKeys.onboarding, {
    needsSetup: false,
    userConfig: {
      defaults: {
        orchestrator_harness: "agy-multi",
        orchestrator_model: "gemini-4-neon",
        worker_harness: "agy-multi",
        worker_model: "gemini-4-hydrogen",
        merge_mode: "auto_when_verified",
      },
    },
    host: {
      git: { available: true, version: "2.48.0" },
      gh: { available: true, authenticated: true, version: "2.65.0" },
      systemdUser: { available: false },
    },
    systemd: { installed: false, statusSummary: "Unavailable" },
    runtimes: [{ id: "agy-multi" }],
  });

  return client;
}

describe("FactoryTopbar & FactoryAppShell Header Context", () => {
  useChromeDomHarness();

  test("UT-TB-01 / UT-TB-02 / UT-TB-03 / UT-TB-04: renders single h1, defaults to Animus, truncates long titles, and omits removed global actions", async () => {
    function DynamicTitleRoute({ title, withAction }: { title?: string; withAction?: boolean }) {
      useFactoryTopbarTitle(title);
      return (
        <div>
          {withAction ? (
            <FactoryTopbarActions>
              <Button type="button" size="sm" data-testid="topbar-action-btn">
                New Run
              </Button>
            </FactoryTopbarActions>
          ) : null}
          <p>Route content</p>
        </div>
      );
    }

    function Harness() {
      const [title, setTitle] = useState<string | undefined>(undefined);
      const [withAction, setWithAction] = useState(false);

      return (
        <FactoryAppShell>
          <DynamicTitleRoute title={title} withAction={withAction} />
          <button
            type="button"
            data-testid="set-runs"
            onClick={() => {
              setTitle("Runs");
              setWithAction(true);
            }}
          >
            Runs
          </button>
          <button type="button" data-testid="set-empty" onClick={() => setTitle("   ")}>
            Empty
          </button>
          <button type="button" data-testid="set-long" onClick={() => setTitle("A".repeat(120))}>
            Long
          </button>
        </FactoryAppShell>
      );
    }

    const client = createSeededQueryClient();
    const view = await renderWithQuery(<Harness />, client);

    try {
      const header = view.host.querySelector('header[data-slot="app-topbar"]');
      expect(header).not.toBeNull();

      // UT-TB-01: SidebarTrigger + vertical Separator + single h1 defaulting to "Animus"
      expect(header?.querySelector('[data-slot="sidebar-trigger"]')).not.toBeNull();
      expect(header?.querySelector('[data-slot="separator"]')).not.toBeNull();
      const headings = header?.querySelectorAll("h1") ?? [];
      expect(headings).toHaveLength(1);
      const h1 = headings[0]!;
      expect(h1.textContent).toBe("Animus");
      expect(h1.className).toContain("min-w-0");
      expect(h1.className).toContain("truncate");

      // UT-TB-02: No breadcrumbs, no NotificationCenter, no Theme toggle, no Search button in topbar
      expect(header?.querySelector('[data-slot="breadcrumb"]')).toBeNull();
      expect(header?.querySelector('[data-slot="breadcrumb-list"]')).toBeNull();
      expect(header?.querySelector('[data-slot="notification-center"]')).toBeNull();
      expect(header?.querySelector('button[aria-label="Toggle theme"]')).toBeNull();
      expect(header?.querySelector('button[aria-label="Search or jump to"]')).toBeNull();

      // UT-TB-03: Right-side actions container exists, right-aligned & non-shrinking, empty initially
      const actionsSlot = header?.querySelector('[data-slot="factory-topbar-actions"]');
      expect(actionsSlot).not.toBeNull();
      expect(actionsSlot?.className).toContain("ms-auto");
      expect(actionsSlot?.className).toContain("shrink-0");
      expect(actionsSlot?.children).toHaveLength(0);

      // Update to "Runs" with action button
      await act(async () => {
        (view.host.querySelector('[data-testid="set-runs"]') as HTMLButtonElement).click();
      });
      expect(h1.textContent).toBe("Runs");
      expect(actionsSlot?.querySelector('[data-testid="topbar-action-btn"]')).not.toBeNull();
      expect(view.host.querySelectorAll("h1")).toHaveLength(1);

      // UT-TB-04: Empty / whitespace title falls back cleanly to "Animus"
      await act(async () => {
        (view.host.querySelector('[data-testid="set-empty"]') as HTMLButtonElement).click();
      });
      expect(h1.textContent).toBe("Animus");

      // UT-TB-04: 120-char long title preserves truncation & shrink-0 actions slot
      await act(async () => {
        (view.host.querySelector('[data-testid="set-long"]') as HTMLButtonElement).click();
      });
      expect(h1.textContent).toBe("A".repeat(120));
      expect(h1.className).toContain("min-w-0");
      expect(h1.className).toContain("truncate");
      expect(actionsSlot?.className).toContain("shrink-0");
    } finally {
      client.clear();
      await view.cleanup();
    }
  });

  test("UT-PT-01 / UT-PT-02: handles unmount cleanup and TanStack Router overlapping route transitions without clobbering incoming route", async () => {
    function RouteA() {
      useFactoryTopbarTitle("Runs");
      return (
        <FactoryTopbarActions>
          <Button type="button" size="sm" data-testid="route-a-action">
            New Run
          </Button>
        </FactoryTopbarActions>
      );
    }

    function RouteB() {
      useFactoryTopbarTitle("Inbox");
      return (
        <FactoryTopbarActions>
          <Button type="button" size="sm" data-testid="route-b-action">
            Filter Inbox
          </Button>
        </FactoryTopbarActions>
      );
    }

    function OverlapHarness() {
      const [showA, setShowA] = useState(true);
      const [showB, setShowB] = useState(false);

      return (
        <FactoryTopbarProvider>
          <SidebarProvider defaultOpen>
            <FactoryTopbar />
            <div data-slot="app-content">
              {showA ? <RouteA /> : null}
              {showB ? <RouteB /> : null}
              <button type="button" data-testid="mount-b" onClick={() => setShowB(true)}>
                Mount B
              </button>
              <button type="button" data-testid="unmount-a" onClick={() => setShowA(false)}>
                Unmount A
              </button>
              <button type="button" data-testid="unmount-b" onClick={() => setShowB(false)}>
                Unmount B
              </button>
            </div>
          </SidebarProvider>
        </FactoryTopbarProvider>
      );
    }

    const view = await renderWithQuery(<OverlapHarness />);

    try {
      const header = view.host.querySelector('header[data-slot="app-topbar"]')!;
      const actionsSlot = header.querySelector('[data-slot="factory-topbar-actions"]')!;

      // Initial: Route A owns title and actions
      expect(header.querySelector("h1")?.textContent).toBe("Runs");
      expect(actionsSlot.querySelector('[data-testid="route-a-action"]')).not.toBeNull();
      expect(actionsSlot.querySelector('[data-testid="route-b-action"]')).toBeNull();

      // Overlap step 1: Route B mounts BEFORE Route A unmounts
      await act(async () => {
        (view.host.querySelector('[data-testid="mount-b"]') as HTMLButtonElement).click();
      });
      expect(header.querySelector("h1")?.textContent).toBe("Inbox");
      expect(actionsSlot.querySelector('[data-testid="route-b-action"]')).not.toBeNull();
      expect(actionsSlot.querySelector('[data-testid="route-a-action"]')).toBeNull();

      // Overlap step 2: Outgoing Route A unmounts — must NOT clobber Route B's title or actions
      await act(async () => {
        (view.host.querySelector('[data-testid="unmount-a"]') as HTMLButtonElement).click();
      });
      expect(header.querySelector("h1")?.textContent).toBe("Inbox");
      expect(actionsSlot.querySelector('[data-testid="route-b-action"]')).not.toBeNull();

      // UT-PT-01: Unmounting Route B reverts title to "Animus" and empties portal actions
      await act(async () => {
        (view.host.querySelector('[data-testid="unmount-b"]') as HTMLButtonElement).click();
      });
      expect(header.querySelector("h1")?.textContent).toBe("Animus");
      expect(actionsSlot.children).toHaveLength(0);
    } finally {
      await view.cleanup();
    }
  });

  test("UT-PT-03 / UT-PT-04: stays idempotent under React.StrictMode and supports dynamic loading -> loaded -> error title transitions", async () => {
    function DynamicRunRoute() {
      const [phase, setPhase] = useState<"loading" | "loaded" | "error">("loading");
      const title = phase === "loaded" ? "run_123" : "Run";
      useFactoryTopbarTitle(title);

      return (
        <div>
          <FactoryTopbarActions>
            <Button type="button" size="xs" data-testid="strict-action">
              Cancel
            </Button>
          </FactoryTopbarActions>
          <button type="button" data-testid="phase-loaded" onClick={() => setPhase("loaded")}>
            Loaded
          </button>
          <button type="button" data-testid="phase-error" onClick={() => setPhase("error")}>
            Error
          </button>
        </div>
      );
    }

    const view = await renderWithQuery(
      <React.StrictMode>
        <FactoryTopbarProvider>
          <SidebarProvider defaultOpen>
            <FactoryTopbar />
            <DynamicRunRoute />
          </SidebarProvider>
        </FactoryTopbarProvider>
      </React.StrictMode>,
    );

    try {
      const header = view.host.querySelector('header[data-slot="app-topbar"]')!;
      expect(header.querySelector("h1")?.textContent).toBe("Run");
      // StrictMode double-mount must leave exactly one copy of the portaled action button
      expect(header.querySelectorAll('[data-testid="strict-action"]')).toHaveLength(1);

      await act(async () => {
        (view.host.querySelector('[data-testid="phase-loaded"]') as HTMLButtonElement).click();
      });
      expect(header.querySelector("h1")?.textContent).toBe("run_123");

      await act(async () => {
        (view.host.querySelector('[data-testid="phase-error"]') as HTMLButtonElement).click();
      });
      expect(header.querySelector("h1")?.textContent).toBe("Run");
    } finally {
      await view.cleanup();
    }
  });

  test("UT-PT-05: preserves TanStack Form context across portal for ResetButton and SubmitButton", async () => {
    let submittedBranch: string | null = null;
    let resolveSubmit: (() => void) | null = null;

    function SettingsFormRoute() {
      useFactoryTopbarTitle("Factory Settings");
      const formId = useId();
      const form = useAppForm({
        defaultValues: { defaultBranch: "master" },
        onSubmit: async ({ value }) => {
          submittedBranch = value.defaultBranch;
          await new Promise<void>((resolve) => {
            resolveSubmit = resolve;
          });
        },
      });

      return (
        <Form id={formId} form={form}>
          <FactoryTopbarActions>
            <form.ResetButton size="sm" data-testid="portal-reset" />
            <form.SubmitButton
              size="sm"
              form={formId}
              loadingLabel="Saving…"
              data-testid="portal-submit"
            >
              Save Settings
            </form.SubmitButton>
          </FactoryTopbarActions>
          <form.AppField name="defaultBranch">
            {(field) => <field.TextField label="Default Branch" />}
          </form.AppField>
        </Form>
      );
    }

    const view = await renderWithQuery(
      <FactoryTopbarProvider>
        <SidebarProvider defaultOpen>
          <FactoryTopbar />
          <div data-slot="app-content">
            <SettingsFormRoute />
          </div>
        </SidebarProvider>
      </FactoryTopbarProvider>,
    );

    try {
      const header = view.host.querySelector('header[data-slot="app-topbar"]')!;
      const resetBtn = header.querySelector('[data-testid="portal-reset"]') as HTMLButtonElement;
      const submitBtn = header.querySelector('[data-testid="portal-submit"]') as HTMLButtonElement;
      const input = view.host.querySelector('input[name="defaultBranch"]') as HTMLInputElement;

      expect(resetBtn).not.toBeNull();
      expect(submitBtn).not.toBeNull();
      expect(input).not.toBeNull();

      // 1. Pristine state: ResetButton is disabled
      expect(resetBtn.disabled).toBe(true);
      expect(submitBtn.disabled).toBe(false);
      expect(input.value).toBe("master");

      // 2. Edit field -> form becomes dirty -> portaled ResetButton enables
      await act(async () => {
        setInputValue(input, "main");
      });
      expect(input.value).toBe("main");
      expect(resetBtn.disabled).toBe(false);

      // 3. Click portaled ResetButton -> resets field back to "master"
      await act(async () => {
        resetBtn.click();
      });
      expect(input.value).toBe("master");
      expect(resetBtn.disabled).toBe(true);

      // 4. Edit field again and submit via portaled SubmitButton -> shows loadingLabel & submits
      await act(async () => {
        setInputValue(input, "develop");
      });
      await act(async () => {
        submitBtn.click();
        await Promise.resolve();
      });
      expect(submittedBranch).toBe("develop");
      expect(submitBtn.textContent).toContain("Saving…");
      expect(submitBtn.disabled).toBe(true);

      await act(async () => {
        resolveSubmit?.();
        await Promise.resolve();
      });
      expect(submitBtn.textContent).toContain("Save Settings");
      expect(submitBtn.disabled).toBe(false);
    } finally {
      await view.cleanup();
    }
  });
});

describe("FactorySidebar Search Trigger & Inbox Badge", () => {
  useChromeDomHarness();

  test("UT-SB-01 / UT-SB-02 / UT-SB-03: renders Search button without max-md:hidden, invokes Command Center callback, and preserves Inbox badge", async () => {
    let commandCenterOpened = 0;
    const client = createSeededQueryClient();

    const view = await renderWithQuery(
      <SidebarProvider defaultOpen>
        <FactorySidebar
          currentPath="/runs"
          onOpenCommandCenter={() => {
            commandCenterOpened += 1;
          }}
          onOpenAddFactory={() => {}}
          onOpenSettings={() => {}}
        />
      </SidebarProvider>,
      client,
    );

    try {
      // UT-SB-01: Search button item must NOT have max-md:hidden
      const searchBtn = view.host.querySelector(
        'button[aria-label="Search or jump to"]',
      ) as HTMLButtonElement | null;
      expect(searchBtn).not.toBeNull();
      const menuItem = searchBtn?.closest('[data-slot="sidebar-menu-item"]');
      expect(menuItem).not.toBeNull();
      expect(menuItem?.className ?? "").not.toContain("max-md:hidden");

      // UT-SB-02: Clicking invokes onOpenCommandCenter
      await act(async () => {
        searchBtn?.click();
      });
      expect(commandCenterOpened).toBe(1);

      // UT-SB-03: Inbox badge displays pending count (2 seeded items)
      const badge = view.host.querySelector('[data-slot="sidebar-menu-badge"]');
      expect(badge).not.toBeNull();
      expect(badge?.textContent?.trim()).toBe("2");
    } finally {
      client.clear();
      await view.cleanup();
    }
  });
});

describe("UserSettingsDialog -> Interface Section", () => {
  useChromeDomHarness();

  test("UT-SD-01 / UT-SD-02 / UT-SD-03: renames section to Interface, switches Light/Dark/System themes, filters via search, and submits UserDefaultsForm", async () => {
    const client = createSeededQueryClient();
    const updateSpy = spyOn(animusClient, "updateUserConfig").mockResolvedValue({
      ok: true,
    } as never);

    const view = await renderWithQuery(
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
        <UserSettingsDialog open onOpenChange={() => {}} defaultSection="providers" />
      </ThemeProvider>,
      client,
    );

    try {
      // UT-SD-01: Nav item is "Interface" and not "Defaults & Appearance"
      expect(document.body.textContent).not.toContain("Defaults & Appearance");

      const findNavItem = (label: string) =>
        Array.from(
          document.body.querySelectorAll<HTMLButtonElement>('[data-slot="settings-nav-item"]'),
        ).find((btn) => btn.textContent?.includes(label));

      const interfaceNavBtn = findNavItem("Interface");
      expect(interfaceNavBtn).toBeDefined();

      // Search filtering for "theme" and "interface" matches Interface
      const searchInput = document.body.querySelector(
        'input[placeholder="Search"]',
      ) as HTMLInputElement | null;
      expect(searchInput).not.toBeNull();

      await act(async () => {
        setInputValue(searchInput!, "interface");
      });
      expect(findNavItem("Interface")).toBeDefined();
      expect(findNavItem("Providers")).toBeUndefined();

      await act(async () => {
        setInputValue(searchInput!, "theme");
      });
      expect(findNavItem("Interface")).toBeDefined();

      await act(async () => {
        setInputValue(searchInput!, "");
      });

      // Navigate into Interface section
      await act(async () => {
        findNavItem("Interface")?.click();
      });
      expect(document.body.textContent).toContain("Theme mode, default models, and merge autonomy");

      // UT-SD-02: Light / Dark / System theme buttons switch theme and update aria-pressed & <html> class
      const getThemeButton = (label: "light" | "dark" | "system") =>
        Array.from(document.body.querySelectorAll("button")).find(
          (btn) => btn.textContent?.trim().toLowerCase() === label,
        );

      const lightBtn = getThemeButton("light");
      const darkBtn = getThemeButton("dark");
      const systemBtn = getThemeButton("system");
      expect(lightBtn).toBeDefined();
      expect(darkBtn).toBeDefined();
      expect(systemBtn).toBeDefined();

      await act(async () => {
        darkBtn?.click();
      });
      expect(darkBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(lightBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(document.documentElement.classList.contains("dark")).toBe(true);

      await act(async () => {
        lightBtn?.click();
      });
      expect(lightBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(darkBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(document.documentElement.classList.contains("light")).toBe(true);

      await act(async () => {
        systemBtn?.click();
      });
      expect(systemBtn?.getAttribute("aria-pressed")).toBe("true");

      // UT-SD-03: UserDefaultsForm renders and submits
      const orchestratorInput = document.body.querySelector(
        'input[name="orchestratorModel"]',
      ) as HTMLInputElement | null;
      expect(orchestratorInput).not.toBeNull();
      expect(orchestratorInput?.value).toBe("gemini-4-neon");

      await act(async () => {
        setInputValue(orchestratorInput!, "gemini-4-pro");
      });

      const saveDefaultsBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Save Defaults"),
      );
      expect(saveDefaultsBtn).toBeDefined();

      await act(async () => {
        saveDefaultsBtn?.click();
        await Promise.resolve();
      });
      expect(updateSpy).toHaveBeenCalledTimes(1);
    } finally {
      updateSpy.mockRestore();
      client.clear();
      await view.cleanup();
    }
  });
});

describe("_factory/* Route Header Consolidation Invariants", () => {
  const ROUTES_DIR = resolve(import.meta.dir, "../src/routes/_factory");
  const FACTORY_ROUTE_FILES = [
    "chat.tsx",
    "inbox.tsx",
    "runs/index.tsx",
    "runs/$runId.tsx",
    "factories/$factoryId/index.tsx",
    "factories/$factoryId/agents.tsx",
    "factories/$factoryId/workflows.tsx",
    "factories/$factoryId/automations.tsx",
    "factories/$factoryId/self-improvement.tsx",
    "factories/$factoryId/settings.tsx",
  ] as const;

  test("no _factory/* route imports or renders PageHeader or duplicate h1 headings", () => {
    for (const relPath of FACTORY_ROUTE_FILES) {
      const source = readFileSync(resolve(ROUTES_DIR, relPath), "utf8");
      expect(source).not.toContain("PageHeader");
      expect(source).not.toContain("<h1");
      expect(source).toContain("useFactoryTopbarTitle(");
    }
  });

  test("each _factory/* route wires the exact topbar title and actions contract", () => {
    const readRoute = (relPath: string) => readFileSync(resolve(ROUTES_DIR, relPath), "utf8");

    const chat = readRoute("chat.tsx");
    expect(chat).toContain('useFactoryTopbarTitle(sessionStarted ? "Chat" : "New Chat")');
    expect(chat).toMatch(/<FactoryTopbarActions>\s*<ChatHistoryPopover/);

    const inbox = readRoute("inbox.tsx");
    expect(inbox).toContain('useFactoryTopbarTitle("Inbox")');
    expect(inbox).toContain("<FactoryTopbarActions>");
    expect(inbox).toContain('aria-label="Filter by Factory"');

    const runs = readRoute("runs/index.tsx");
    expect(runs).toContain('useFactoryTopbarTitle("Runs")');
    expect(runs).toContain("<FactoryTopbarActions>");
    expect(runs).toContain("Control Chat");
    expect(runs).toContain("New Run");

    const runDetail = readRoute("runs/$runId.tsx");
    expect(runDetail).toContain('useFactoryTopbarTitle(inspection?.run.id ?? "Run")');
    expect(runDetail).toContain("<FactoryTopbarActions>");
    expect(runDetail).not.toContain(
      '<span className="font-mono text-sm font-semibold">{run.id}</span>',
    );

    const factoryDash = readRoute("factories/$factoryId/index.tsx");
    expect(factoryDash).toContain('useFactoryTopbarTitle(payload?.factory.name ?? "Factory")');
    expect(factoryDash).toContain("<FactoryTopbarActions>");

    const agents = readRoute("factories/$factoryId/agents.tsx");
    expect(agents).toContain('useFactoryTopbarTitle("Agents")');
    expect(agents).toContain("<FactoryTopbarActions>");
    expect(agents.match(/Add Agent/g)).toHaveLength(1);
    expect(agents).not.toContain("New Playbook");

    const workflows = readRoute("factories/$factoryId/workflows.tsx");
    expect(workflows).toContain('useFactoryTopbarTitle("Workflows")');
    expect(workflows).toContain("<FactoryTopbarActions>");

    const automations = readRoute("factories/$factoryId/automations.tsx");
    expect(automations).toContain('useFactoryTopbarTitle("Automations")');
    expect(automations).toContain("<FactoryTopbarActions>");
    expect(automations).toContain("<Form id={formId} form={form}");
    expect(automations).toContain("form={formId}");

    const selfImprovement = readRoute("factories/$factoryId/self-improvement.tsx");
    expect(selfImprovement).toContain('useFactoryTopbarTitle("Self-Improvement")');
    expect(selfImprovement).toContain("<FactoryTopbarActions>");

    const settings = readRoute("factories/$factoryId/settings.tsx");
    expect(settings).toContain('useFactoryTopbarTitle("Factory Settings")');
    expect(settings).toContain("<FactoryTopbarActions>");
    expect(settings).toContain("<Form id={formId} form={form}");
    expect(settings).toContain("form={formId}");
  });
});
