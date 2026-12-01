import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { notifyManager, QueryClient } from "@tanstack/react-query";
import * as React from "react";
import { act } from "react";

import { SidebarProvider } from "@monorepo-boilerplate/ui/components/sidebar";
import { Toaster } from "@monorepo-boilerplate/ui/components/sonner";

import { chromeMocks, renderWithQuery, useChromeDomHarness } from "./dom-test-harness";

const { AppSidebar } = await import("../src/components/app-sidebar");
const { useFlag } = await import("../src/lib/use-flag");
const { useUiPrefs } = await import("../src/lib/ui-prefs-store");

describe("AppSidebar OrganizationSwitcher & useFlag integration (TC-05)", () => {
  useChromeDomHarness();

  beforeAll(() => {
    notifyManager.setScheduler((cb) => {
      queueMicrotask(cb);
    });
  });

  afterAll(() => {
    notifyManager.setScheduler((cb) => {
      setTimeout(cb, 0);
    });
  });

  test("renders OrganizationSwitcher in static single-org brand header mode when orgCreation flag is false", async () => {
    const view = await renderWithQuery(
      <SidebarProvider defaultOpen>
        <AppSidebar
          currentPath="/dashboard"
          onOpenCommandCenter={() => {}}
          onOpenSettings={() => {}}
        />
      </SidebarProvider>,
    );

    try {
      await act(async () => {
        await view.client.refetchQueries({ queryKey: ["flags", "evaluate", "orgCreation"] });
      });

      const staticHeader = view.host.querySelector('[data-slot="organization-switcher-static"]');
      const interactiveTrigger = view.host.querySelector(
        '[data-slot="organization-switcher-trigger"]',
      );
      expect(staticHeader).not.toBeNull();
      expect(interactiveTrigger).toBeNull();
      expect(staticHeader?.textContent).toContain("monorepo-boilerplate");
      expect(staticHeader?.textContent).toContain("owner");
    } finally {
      view.client.clear();
      await view.cleanup();
    }
  });

  test("switches organization, resets TanStack Query caches, and rolls back on failure", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["customers", "list", { search: "" }], {
      rows: [{ id: "org-1-customer" }],
      rowCount: 1,
    });

    let refetchSessionCalls = 0;
    let refetchOrgsCalls = 0;
    chromeMocks.sessionHookState = {
      ...chromeMocks.sessionHookState,
      data: {
        user: { id: "u-1", name: "Ada", email: "ada@example.com", role: "user" },
        session: { id: "s-1", impersonatedBy: null, activeOrganizationId: "org-1" },
      },
      refetch: async () => {
        refetchSessionCalls += 1;
      },
    };
    chromeMocks.organizationsState = {
      data: [
        {
          id: "org-1",
          name: "Alpha Corp",
          slug: "alpha",
          logo: null,
          createdAt: new Date(),
        },
        {
          id: "org-2",
          name: "Beta Labs",
          slug: "beta",
          logo: null,
          createdAt: new Date(),
        },
      ],
      isPending: false,
      refetch: async () => {
        refetchOrgsCalls += 1;
      },
    };
    chromeMocks.activeOrganizationState = {
      data: {
        id: "org-1",
        name: "Alpha Corp",
        slug: "alpha",
        logo: null,
        members: [{ id: "m-1", organizationId: "org-1", userId: "u-1", role: "owner" }],
        invitations: [],
      },
      isPending: false,
    };

    const resetSpyCalls: number[] = [];
    const originalReset = queryClient.resetQueries.bind(queryClient);
    queryClient.resetQueries = (async (...args: Parameters<typeof queryClient.resetQueries>) => {
      resetSpyCalls.push(1);
      return originalReset(...args);
    }) as typeof queryClient.resetQueries;

    const setActiveCalls: string[] = [];
    const activatedIds: string[] = [];
    let shouldFail = true;
    chromeMocks.setActiveOrganizationImpl = async ({ organizationId }) => {
      setActiveCalls.push(organizationId);
      if (shouldFail && organizationId === "org-2") {
        return { error: { message: "Switch rejected by server" } };
      }
      activatedIds.push(organizationId);
      return { data: { id: organizationId }, error: null };
    };

    const view = await renderWithQuery(
      <SidebarProvider defaultOpen>
        <Toaster />
        <AppSidebar
          currentPath="/dashboard"
          onOpenCommandCenter={() => {}}
          onOpenSettings={() => {}}
        />
      </SidebarProvider>,
      queryClient,
    );

    try {
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ["flags", "evaluate", "orgCreation"] });
      });

      const trigger = view.host.querySelector(
        '[data-slot="organization-switcher-trigger"]',
      ) as HTMLButtonElement | null;
      expect(trigger).not.toBeNull();

      // Failing switch restores previousOrganizationId on server, refetches session/orgs,
      // and keeps query cache intact.
      await act(async () => {
        trigger?.click();
      });
      const betaItem = Array.from(
        document.body.querySelectorAll('[data-slot="command-item"]'),
      ).find((el) => el.textContent?.includes("Beta Labs")) as HTMLElement | undefined;
      expect(betaItem).toBeDefined();

      await act(async () => {
        betaItem?.click();
        await Promise.resolve();
      });

      expect(setActiveCalls).toEqual(["org-2", "org-1"]);
      expect(activatedIds).toEqual(["org-1"]);
      expect(refetchSessionCalls).toBe(1);
      expect(refetchOrgsCalls).toBe(1);
      expect(resetSpyCalls).toHaveLength(0);
      expect(queryClient.getQueryData(["customers", "list", { search: "" }])).toBeDefined();
      expect(document.body.textContent).toContain("Switch rejected by server");

      // Popover remains open after failed switch so the user can retry immediately.
      shouldFail = false;
      const betaRetryItem = Array.from(
        document.body.querySelectorAll('[data-slot="command-item"]'),
      ).find((el) => el.textContent?.includes("Beta Labs")) as HTMLElement | undefined;
      expect(betaRetryItem).toBeDefined();

      await act(async () => {
        betaRetryItem?.click();
        await Promise.resolve();
      });

      expect(activatedIds).toEqual(["org-1", "org-2"]);
      expect(resetSpyCalls).toHaveLength(1);
      expect(chromeMocks.routerInvalidateCalls).toBe(1);
      expect(queryClient.getQueryData(["customers", "list", { search: "" }])).toBeUndefined();
    } finally {
      queryClient.clear();
      await view.cleanup();
    }
  });

  test("does not falsely mark organizations[0] active when session activeOrganizationId is null", async () => {
    chromeMocks.sessionHookState = {
      ...chromeMocks.sessionHookState,
      data: {
        user: { id: "u-1", name: "Ada", email: "ada@example.com", role: "user" },
        session: { id: "s-1", impersonatedBy: null, activeOrganizationId: null },
      },
    };
    chromeMocks.organizationsState = {
      data: [
        { id: "org-1", name: "Alpha Corp", slug: "alpha", logo: null, createdAt: new Date() },
        { id: "org-2", name: "Beta Labs", slug: "beta", logo: null, createdAt: new Date() },
      ],
      isPending: false,
      refetch: async () => {},
    };
    chromeMocks.activeOrganizationState = {
      data: null,
      isPending: false,
    };

    const view = await renderWithQuery(
      <SidebarProvider defaultOpen>
        <AppSidebar
          currentPath="/dashboard"
          onOpenCommandCenter={() => {}}
          onOpenSettings={() => {}}
        />
      </SidebarProvider>,
    );

    try {
      await act(async () => {
        await view.client.refetchQueries({ queryKey: ["flags", "evaluate", "orgCreation"] });
      });

      const trigger = view.host.querySelector(
        '[data-slot="organization-switcher-trigger"]',
      ) as HTMLButtonElement | null;
      expect(trigger?.textContent).toContain("Select organization");
      expect(trigger?.textContent).not.toContain("Alpha Corp");

      await act(async () => {
        trigger?.click();
      });
      const content = document.body.querySelector('[data-slot="organization-switcher-content"]');
      expect(content?.querySelector('[data-active-org="true"]')).toBeNull();
    } finally {
      view.client.clear();
      await view.cleanup();
    }
  });

  test("useFlag evaluates via TanStack Query and never stores flags in Zustand ui-prefs", async () => {
    chromeMocks.flagValues.orgCreation = true;

    function FlagProbe() {
      const flag = useFlag("orgCreation");
      return <div data-testid="flag-probe">{flag.enabled ? "enabled" : "disabled"}</div>;
    }

    const view = await renderWithQuery(<FlagProbe />);
    try {
      await act(async () => {
        await view.client.refetchQueries({ queryKey: ["flags", "evaluate", "orgCreation"] });
        await Promise.resolve();
      });
      expect(view.host.querySelector('[data-testid="flag-probe"]')?.textContent).toBe("enabled");
      expect(Object.keys(useUiPrefs.getState())).not.toContain("flags");
      expect(Object.keys(useUiPrefs.getState())).not.toContain("orgCreation");
    } finally {
      view.client.clear();
      await view.cleanup();
    }
  });
});
